import { envs } from "../../config/envs";
import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

@Entity(`${envs.DB_PREFIX}translation_events`)
export class TranslationEvent {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  table_name: string;

  @Column()
  field: string;

  @Column('text')
  new_value: string;

  @Column()
  identifier: string;

  @Column({ type: 'varchar', length: 255, default: '' })
  page: string;

  @Column({default: 'pending'})
  status: string;

  /** Motivo del último fallo; se limpia al procesarse bien. */
  @Column('text', { nullable: true })
  error_content: string | null;


  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

}
