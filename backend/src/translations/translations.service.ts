import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Subject } from 'rxjs';
import OpenAI from 'openai';

import { MysqlService } from 'src/common/services/mysql/mysql.service';
import { envs } from 'src/config/envs';
import { ClienteTranslation } from './entities/clientTranslations.entity';
import { TranslationTable } from 'src/translation-tables/entities/translation-table.entity';
import { Language } from 'src/languages/entities/language.entity';
import { Cron, CronExpression } from '@nestjs/schedule';

type StreamEventType = 'info' | 'warn' | 'progress' | 'error' | 'complete';

export interface StreamPayload {
  type: StreamEventType;
  message: string;
  tableName?: string;
  columnName?: string;
  lang?: string;
  batchIndex?: number;
  totalBatches?: number;
  batchChars?: number;
  charsUsed?: number;
  remainingChars?: number;
  status?: string;
}

export interface SseMessageEvent {
  data: StreamPayload;
}

type SseEmitter = (payload: StreamPayload) => void;

const TRANSLATION_CONFLICT_PATHS = [
  'table_name',
  'lang',
  'field',
  'identifier',
  'page',
] as const;

@Injectable()
export class TranslationsService {
  private readonly deepseekClient: OpenAI;
  private readonly oneSecond = 1000;
  private readonly maxCharsPerBatch = 5000;
  private readonly logger = new Logger(TranslationsService.name);

  constructor(
    private readonly mysqlService: MysqlService,
    @InjectRepository(ClienteTranslation)
    private readonly clienteTranslationRepository: Repository<ClienteTranslation>,
    @InjectRepository(TranslationTable)
    private readonly translationTableRepository: Repository<TranslationTable>,
    @InjectRepository(Language)
    private readonly languageRepository: Repository<Language>,
  ) {
    this.deepseekClient = new OpenAI({
      apiKey: envs.DEEPSEEK_API_KEY,
      baseURL: 'https://api.deepseek.com',
    });
  }

  


  async handleTranslations(lang: string) {
    const usage = this.getCharLimit();
    this.logger.log(`Límite de caracteres configurado: ${usage}`);

    const results: { tableName: string; columnName: string; lang: string; status: string }[] = [];
    let charsUsed = 0;

    const translationTables = await this.translationTableRepository.find({
      order: { table_name: 'ASC' },
    });

    for (const table of translationTables) {
      for (const column of table.columns) {
        const remainingChars = usage - charsUsed;
        if (remainingChars <= 0) {
          this.logger.warn('Límite de caracteres alcanzado, deteniendo traducciones');
          return { message: 'Límite de caracteres alcanzado', results, charsUsed };
        }

        this.logger.log(`[${table.table_name}] Traduciendo columna: ${column}`);
        const result = await this.translateTable(
          table.table_name,
          column,
          lang,
          remainingChars,
          table.identifier || "id",
          table.field_name || undefined,
          table.page || undefined,
        );

        results.push({
          tableName: table.table_name,
          columnName: column,
          lang: lang,
          status: result.status,
        });
        charsUsed += result.charsUsed;
      }
    }

    return { message: "Traducciones completadas", results, charsUsed };
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  async handleTranslationsCron() {
    if (envs.ENVIRONMENT === 'development') {
      return;
    }
    const languages = await this.languageRepository.find({
      where: { is_active: true, is_default: false },
      order: { code: 'ASC' },
    });

    for (const language of languages) {
      await this.handleTranslations(language.code);
    }

  }


  async handleTranslationsStream(subject: Subject<SseMessageEvent>, lang: string = 'en'): Promise<void> {
    const emit: SseEmitter = (payload) => subject.next({ data: payload });

    try {
      const usage = this.getCharLimit();
      emit({
        type: 'info',
        message: `Límite de caracteres configurado: ${usage}`,
        remainingChars: usage,
      });

      let charsUsed = 0;

      const translationTables = await this.translationTableRepository.find({
        order: { table_name: "ASC" },
      });

      for (const table of translationTables) {
        this.logger.log(`[${table.table_name}] Traduciendo tabla: ${table.table_name}`);
        for (const column of table.columns) {
          this.logger.log(`[${table.table_name}] Traduciendo columna: ${column}`);
          const remainingChars = usage - charsUsed;

          if (remainingChars <= 0) {
            emit({
              type: 'warn',
              message: 'Límite de caracteres alcanzado, se detiene el proceso.',
              remainingChars: 0,
              charsUsed,
            });
            emit({
              type: 'complete',
              message: 'Proceso completado por límite de caracteres.',
              charsUsed,
              remainingChars: 0,
            });
            return;
          }

          emit({
            type: 'info',
            message: `Iniciando ${table.table_name}.${column}`,
            tableName: table.table_name,
            columnName: column,
            lang: lang,
            remainingChars,
          });

          const result = await this.translateTable(
            table.table_name,
            column,
            lang,
            remainingChars,
            table.identifier || "id",
            table.field_name || undefined,
            table.page || undefined,
            emit,
          );

          charsUsed += result.charsUsed;

          emit({
            type: 'progress',
            message: `Finalizó ${table.table_name}.${column} con estado ${result.status}`,
            tableName: table.table_name,
            columnName: column,
            lang: lang,
            status: result.status,
            charsUsed,
            remainingChars: usage - charsUsed,
          });
        }
      }

      emit({
        type: 'complete',
        message: 'Traducciones completadas correctamente.',
        charsUsed,
        remainingChars: usage - charsUsed,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error desconocido';
      emit({ type: 'error', message: `Error en traducción: ${message}` });
    } finally {
      subject.complete();
    }
  }

  private async translateTable(
    tableName: string,
    columnName: string,
    lang: string,
    charLimit: number,
    identifierCol = 'id',
    fieldNameCol?: string,
    pageSource?: string,
    emit?: SseEmitter,
  ) {
    const fullTableName = `${envs.DB_PREFIX}${tableName}`;
    let charsUsed = 0;

    const remainingRows = await this.getRemainingRows(
      fullTableName,
      columnName,
      lang,
      identifierCol,
      fieldNameCol,
      pageSource,
    );

    if (remainingRows.length === 0) {
      const msg = `[${fullTableName}] Traducciones de '${columnName}' a '${lang}' ya completas`;
      this.logOrEmit('info', msg, emit, { tableName, columnName, lang, status: 'already_complete' });
      return { status: 'already_complete', charsUsed: 0 };
    }

    const validRows = remainingRows.filter((row) => {
      const text = String(row[columnName] ?? '').trim();
      return text.length > 0;
    });

    if (validRows.length === 0) {
      const msg = `[${fullTableName}] No hay textos válidos para traducir`;
      this.logOrEmit('warn', msg, emit, { tableName, columnName, lang, status: 'no_valid_texts' });
      return { status: 'no_valid_texts', charsUsed: 0 };
    }

    const batches = this.splitIntoBatchesByChars(validRows, columnName, this.maxCharsPerBatch);
    this.logOrEmit(
      'info',
      `[${fullTableName}] Pendientes: ${validRows.length}, lotes: ${batches.length}`,
      emit,
      { tableName, columnName, lang },
    );

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      const texts = batch.map((row) => String(row[columnName]).trim());
      const batchChars = texts.reduce((sum, t) => sum + t.length, 0);

      if (charsUsed + batchChars > charLimit) {
        const msg = `[${fullTableName}] Lote requiere ${batchChars} chars, solo quedan ${charLimit - charsUsed
          }. Deteniendo.`;
        this.logOrEmit('warn', msg, emit, {
          tableName,
          columnName,
          lang,
          batchIndex: i + 1,
          totalBatches: batches.length,
          batchChars,
          charsUsed,
          remainingChars: charLimit - charsUsed,
        });
        break;
      }

      const translatedTexts = await this.translateBatchPreservingLineBreaks(
        texts,
        lang,
      );
      charsUsed += batchChars;

      const toSave = batch.map((row, index) =>
        this.clienteTranslationRepository.create({
          table_name: fullTableName,
          lang,
          field: fieldNameCol ? String(row[fieldNameCol]) : columnName,
          value: translatedTexts[index] ?? '',
          identifier: String(row[identifierCol]),
          page: this.normalizePage(row.page),
        }),
      );

      if (toSave.length > 0) {
        await this.clienteTranslationRepository.upsert(toSave, {
          conflictPaths: [...TRANSLATION_CONFLICT_PATHS],
          skipUpdateIfNoValuesChanged: true,
        });
      }

      this.logOrEmit(
        'progress',
        `[${fullTableName}] Lote ${i + 1}/${batches.length} (${batch.length} registros, ${batchChars} chars)`,
        emit,
        {
          tableName,
          columnName,
          lang,
          batchIndex: i + 1,
          totalBatches: batches.length,
          batchChars,
          charsUsed,
          remainingChars: charLimit - charsUsed,
        },
      );

      if (i < batches.length - 1) {
        await this.delay(this.oneSecond * 5);
      }
    }

    return { status: 'done', charsUsed };
  }

  private async getRemainingRows(
    fullTableName: string,
    columnName: string,
    lang: string,
    identifierCol: string,
    fieldNameCol?: string,
    pageSource?: string,
  ): Promise<Record<string, any>[]> {
    const whereCondition: Record<string, any> = { table_name: fullTableName, lang };

    if (!fieldNameCol) {
      whereCondition.field = columnName;
    }

    const translatedRecords = await this.clienteTranslationRepository.find({
      select: ['identifier', 'field', 'page'],
      where: whereCondition,
    });

    const translatedKeySet = new Set(
      translatedRecords.map(
        (r) =>
          `${String(r.identifier)}::${String(r.field)}::${this.normalizePage(r.page)}`,
      ),
    );

    const allRows = await this.querySourceRows(
      fullTableName,
      columnName,
      identifierCol,
      fieldNameCol,
      pageSource,
    );

    if (translatedKeySet.size === 0) {
      return allRows;
    }

    return allRows.filter((row) => {
      const field = fieldNameCol ? String(row[fieldNameCol]) : columnName;
      const page = this.normalizePage(row.page);
      const key = `${String(row[identifierCol])}::${field}::${page}`;
      return !translatedKeySet.has(key);
    });
  }

  private async querySourceRows(
    fullTableName: string,
    columnName: string,
    identifierCol: string,
    fieldNameCol?: string,
    pageSource?: string,
  ): Promise<Record<string, any>[]> {
    const parsedPageSource = this.parsePageSource(pageSource);
    const selectCols = [`t.\`${identifierCol}\` AS \`${identifierCol}\``, `t.\`${columnName}\` AS \`${columnName}\``];

    if (fieldNameCol && fieldNameCol !== identifierCol && fieldNameCol !== columnName) {
      selectCols.push(`t.\`${fieldNameCol}\` AS \`${fieldNameCol}\``);
    }

    if (parsedPageSource?.joinTable) {
      const joinFullTable = `${envs.DB_PREFIX}${parsedPageSource.joinTable}`;
      selectCols.push(
        `COALESCE(p.\`${parsedPageSource.column}\`, '') AS \`page\``,
      );

      return this.mysqlService.query<Record<string, any>>(
        `SELECT ${selectCols.join(', ')}
         FROM \`${fullTableName}\` t
         LEFT JOIN \`${joinFullTable}\` p ON t.\`idback\` = p.\`id\`
         WHERE t.\`${columnName}\` IS NOT NULL
           AND t.\`${columnName}\` != ''
         ORDER BY t.\`${identifierCol}\``,
      );
    }

    if (parsedPageSource?.column) {
      selectCols.push(
        `COALESCE(t.\`${parsedPageSource.column}\`, '') AS \`page\``,
      );
    } else {
      selectCols.push(`'' AS \`page\``);
    }

    return this.mysqlService.query<Record<string, any>>(
      `SELECT ${selectCols.join(', ')}
       FROM \`${fullTableName}\` t
       WHERE t.\`${columnName}\` IS NOT NULL
         AND t.\`${columnName}\` != ''
       ORDER BY t.\`${identifierCol}\``,
    );
  }

  async getTranslationsByTableName(
    tableName: string,
    lang: string,
    fields: string[],
    page?: string,
  ) {
    const where: Record<string, any> = {
      table_name: tableName,
      lang,
      field: In(fields),
    };

    if (page !== undefined) {
      where.page = this.normalizePage(page);
    }

    return await this.clienteTranslationRepository.find({ where });
  }

  private parsePageSource(
    pageSource?: string | null,
  ): { joinTable?: string; column: string } | null {
    const trimmed = pageSource?.trim();
    if (!trimmed) {
      return null;
    }

    const parts = trimmed.split('.');
    if (parts.length === 2) {
      return { joinTable: parts[0], column: parts[1] };
    }

    return { column: parts[0] };
  }

  private normalizePage(page: unknown): string {
    if (page === null || page === undefined) {
      return '';
    }
    return String(page);
  }

  private getCharLimit(): number {
    return 10_000_000;
  }

  private splitIntoBatchesByChars(
    rows: Record<string, any>[],
    columnName: string,
    maxChars: number,
  ): Record<string, any>[][] {
    const batches: Record<string, any>[][] = [];
    let currentBatch: Record<string, any>[] = [];
    let currentChars = 0;

    for (const row of rows) {
      const text = String(row[columnName] ?? '').trim();
      const textLength = text.length;

      if (textLength >= maxChars) {
        if (currentBatch.length > 0) {
          batches.push(currentBatch);
          currentBatch = [];
          currentChars = 0;
        }
        batches.push([row]);
        continue;
      }

      if (currentChars + textLength > maxChars) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }

      currentBatch.push(row);
      currentChars += textLength;
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    return batches;
  }

  private async translateBatchPreservingLineBreaks(
    texts: string[],
    lang: string,
  ): Promise<string[]> {
    type LinePosition = { textIndex: number; lineIndex: number };

    const lineBreakPattern = /\r?\n/;
    const splitTexts = texts.map((text) => text.split(lineBreakPattern));
    const linePositions: LinePosition[] = [];
    const linesToTranslate: string[] = [];

    splitTexts.forEach((lines, textIndex) => {
      lines.forEach((line, lineIndex) => {
        if (!line.trim()) return;
        linePositions.push({ textIndex, lineIndex });
        linesToTranslate.push(line);
      });
    });

    if (linesToTranslate.length === 0) {
      return texts;
    }

    const response = await this.deepseekClient.chat.completions.create({
      model: 'deepseek-flash',
      messages: [
        {
          role: 'system',
          content: `You are a professional translator. Translate each string in the JSON array to the language with ISO code "${lang}". Return ONLY a valid JSON array with the translated strings in the same order, no extra content. Sometimes the text contains html tags, you must preserve them, and the ancors <a href="...">...</a> must be preserved, do not translate them. Preserve any important content that could generate problems if translated`,
        },
        { role: 'user', content: JSON.stringify(linesToTranslate) },
      ],
      temperature: 0.3,
    });

    let translatedLines: string[] = linesToTranslate;
    try {
      const content = response.choices[0]?.message?.content?.trim() ?? '[]';
      const cleaned = content.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      translatedLines = JSON.parse(cleaned) as string[];
    } catch {
      this.logger.warn('No se pudo parsear respuesta de DeepSeek, usando textos originales');
    }

    linePositions.forEach(({ textIndex, lineIndex }, index) => {
      splitTexts[textIndex][lineIndex] = translatedLines[index] ?? '';
    });

    return splitTexts.map((lines) => lines.join('\n'));
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private logOrEmit(
    type: Exclude<StreamEventType, 'complete' | 'error'>,
    message: string,
    emit?: SseEmitter,
    extra?: Omit<StreamPayload, 'type' | 'message'>,
  ) {
    if (emit) {
      emit({ type, message, ...extra });
      return;
    }

    if (type === 'warn') {
      this.logger.warn(message);
      return;
    }

    this.logger.log(message);
  }



}
