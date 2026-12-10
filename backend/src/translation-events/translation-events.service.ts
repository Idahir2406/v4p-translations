import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import OpenAI from 'openai';
import { Repository } from 'typeorm';
import { TranslationEvent } from './entities/translation-event.entity';
import { ClienteTranslation } from 'src/translations/entities/clientTranslations.entity';
import { Language } from 'src/languages/entities/language.entity';
import { envs } from 'src/config/envs';
import { GetTranslationEventsDto } from './dto/get-translation-events.dto';
import { Cron, CronExpression } from '@nestjs/schedule';

@Injectable()
export class TranslationEventsService {
  private readonly logger = new Logger(TranslationEventsService.name);
  private readonly deepseekClient: OpenAI;

  constructor(
    @InjectRepository(TranslationEvent)
    private readonly translationEventRepository: Repository<TranslationEvent>,
    @InjectRepository(ClienteTranslation)
    private readonly clienteTranslationRepository: Repository<ClienteTranslation>,
    @InjectRepository(Language)
    private readonly languageRepository: Repository<Language>,
  ) {
    this.deepseekClient = new OpenAI({
      apiKey: envs.DEEPSEEK_API_KEY,
      baseURL: 'https://api.deepseek.com',
    });
  }

  async getEvents(dto: GetTranslationEventsDto) {
    const { status } = dto;
    const events = await this.translationEventRepository.find({
      where: { status },
      order: { id: 'ASC' },
    });
    return events;
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async processPendingEvents(limit = 100) {
    if (envs.ENVIRONMENT === 'development') {
      return;
    }
    // Primero los pendientes; los que fallaron antes solo llenan el cupo sobrante,
    // así un error permanente nunca bloquea textos nuevos.
    const pending = await this.translationEventRepository.find({
      where: { status: 'pending' },
      order: { id: 'ASC' },
      take: limit,
    });
    const retryable =
      pending.length < limit
        ? await this.translationEventRepository.find({
            where: { status: 'error' },
            order: { updated_at: 'ASC' },
            take: limit - pending.length,
          })
        : [];
    const pendingEvents = [...pending, ...retryable];

    if (pendingEvents.length === 0) {
      return {
        message: 'No hay eventos pendientes para traducir.',
        processedEvents: 0,
        translatedRows: 0,
        errors: 0,
      };
    }

    const languages = await this.languageRepository.find({
      where: { is_active: true, is_default: false },
      order: { code: 'ASC' },
    });
    const languageCodes = languages.map((language) => language.code);

    if (languageCodes.length === 0) {
      return {
        message: 'No hay idiomas activos para procesar eventos.',
        processedEvents: 0,
        translatedRows: 0,
        errors: pendingEvents.length,
      };
    }

    let translatedRows = 0;
    let processedEvents = 0;
    let errors = 0;

    for (const event of pendingEvents) {
      try {
        for (const lang of languageCodes) {
          const translatedText = await this.translateTextForLanguage(event.new_value ?? '', lang);

          await this.clienteTranslationRepository.upsert(
            {
              table_name: event.table_name,
              lang,
              field: event.field,
              value: translatedText,
              identifier: event.identifier,
              page: this.normalizePage(event.page),
            },
            {
              conflictPaths: ['table_name', 'lang', 'field', 'identifier', 'page'],
              skipUpdateIfNoValuesChanged: true,
            },
          );

          translatedRows += 1;
        }

        const processed = await this.translationEventRepository.preload({
          id: event.id,
          status: 'processed',
          error_content: null,
        });
        if (processed) {
          await this.translationEventRepository.save(processed);
        }
        processedEvents += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Error desconocido';
        errors += 1;
        this.logger.error(`Error procesando evento ${event.id}: ${message}`);
        try {
          // update() siempre escribe, así updated_at rota el orden de reintentos.
          await this.translationEventRepository.update(event.id, {
            status: 'error',
            error_content: message.slice(0, 60_000),
          });
        } catch (saveError) {
          const saveMessage = saveError instanceof Error ? saveError.message : String(saveError);
          this.logger.error(`No se pudo guardar el error del evento ${event.id}: ${saveMessage}`);
        }
      }
    }

    return {
      message: 'Procesamiento de eventos completado.',
      processedEvents,
      translatedRows,
      errors,
    };
  }

  private async translateTextForLanguage(text: string, lang: string): Promise<string> {
    const normalizedText = String(text ?? '');
    if (!normalizedText.trim()) {
      return normalizedText;
    }

    const response = await this.deepseekClient.chat.completions.create({
      model: 'deepseek-flash',
      messages: [
        {
          role: 'system',
          content: `You are a professional translator. Translate the following text to the language with ISO code "${lang}". Return ONLY the translated text, no explanations, no extra content. Sometimes the text contains html tags, you must preserve them, and the ancors <a href="...">...</a> must be preserved, do not translate them. Preserve any important content that could generate problems if translated.`,
        },
        { role: 'user', content: normalizedText },
      ],
      temperature: 0.3,
    });

    return response.choices[0]?.message?.content?.trim() ?? normalizedText;
  }

  private normalizePage(page: unknown): string {
    if (page === null || page === undefined) {
      return '';
    }
    return page as string;
  }
}
