import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TranslationsModule } from './translations/translations.module';
import { TranslationTablesModule } from './translation-tables/translation-tables.module';
import { LanguagesModule } from './languages/languages.module';
import { ManagerModule } from './manager/manager.module';
import { AuthModule } from './auth/auth.module';
import { CronJobsService } from './common/services/cron-jobs/cron-jobs.service';
import { ScheduleModule } from '@nestjs/schedule';
import { typeOrmConfig } from './database/datasource';
import { TranslationEventsModule } from './translation-events/translation-events.module';
import { UserModule } from './user/user.module';
import { FavoritesModule } from './favorites/favorites.module';

@Module({
  imports: [
    // Hostinger limita max_connections_per_hour=500 por usuario de BD.
    // El default de Nest (9 reintentos cada 3 s) + restart del contenedor
    // agota ese cupo en minutos si la BD falla al arrancar.
    TypeOrmModule.forRoot({
      ...typeOrmConfig,
      retryAttempts: 3,
      retryDelay: 30_000,
      extra: { connectionLimit: 5 },
    }),
    TranslationsModule,
    TranslationTablesModule,
    LanguagesModule,
    ManagerModule,
    AuthModule,
    ScheduleModule.forRoot(),
    TranslationEventsModule,
    UserModule,
    FavoritesModule,
  ],
  controllers: [AppController],
  providers: [AppService, CronJobsService],
})
export class AppModule {}
