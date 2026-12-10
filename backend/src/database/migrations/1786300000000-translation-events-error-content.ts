import { MigrationInterface, QueryRunner } from "typeorm";

export class TranslationEventsErrorContent1786300000000 implements MigrationInterface {
    name = 'TranslationEventsErrorContent1786300000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`v4p_jtranslation_events\` ADD \`error_content\` text NULL`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE \`v4p_jtranslation_events\` DROP COLUMN \`error_content\``);
    }

}
