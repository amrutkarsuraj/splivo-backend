import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ExpenseInputDto, ParticipantInputDto, PayerInputDto } from '../expenses/expenses.dto.js';
import { PersonalEntryInputDto, PersonalTemplateDto } from '../personal/personal.dto.js';
import { FREQUENCIES, type Frequency } from './calendar.js';

const PAISE = /^(0|[1-9][0-9]{0,17})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A shared expense without its date: each occurrence supplies the date (BR-40). */
export class SharedTemplateDto {
  @IsString()
  @Length(1, 120)
  title: string;

  @Matches(PAISE, { message: 'amountPaise must be an integer string' })
  amountPaise: string;

  @IsUUID()
  categoryId: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsIn(['EQUAL', 'EXACT', 'PERCENT', 'SHARES'])
  splitMethod: 'EQUAL' | 'EXACT' | 'PERCENT' | 'SHARES';

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PayerInputDto)
  payers: PayerInputDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ParticipantInputDto)
  participants: ParticipantInputDto[];
}

export class CreateScheduleDto {
  @IsIn(['SHARED', 'PERSONAL'])
  kind: 'SHARED' | 'PERSONAL';

  @ValidateIf((o: CreateScheduleDto) => o.kind === 'SHARED')
  @IsUUID()
  scopeId?: string;

  @IsIn(FREQUENCIES)
  frequency: Frequency;

  @Matches(DATE, { message: 'startDate must be YYYY-MM-DD' })
  startDate: string;

  @IsOptional()
  @Matches(DATE, { message: 'endDate must be YYYY-MM-DD' })
  endDate?: string;

  @ValidateIf((o: CreateScheduleDto) => o.kind === 'SHARED')
  @ValidateNested()
  @Type(() => SharedTemplateDto)
  shared?: SharedTemplateDto;

  @ValidateIf((o: CreateScheduleDto) => o.kind === 'PERSONAL')
  @ValidateNested()
  @Type(() => PersonalTemplateDto)
  personal?: PersonalTemplateDto;
}

/** BR-43: edits apply to future drafts only; stale revisions are rejected. */
export class UpdateScheduleDto {
  @IsInt()
  @Min(1)
  expectedRevision: number;

  @IsOptional()
  @IsIn(FREQUENCIES)
  frequency?: Frequency;

  @IsOptional()
  @Matches(DATE)
  startDate?: string;

  /** null removes the end date. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(DATE)
  endDate?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => SharedTemplateDto)
  shared?: SharedTemplateDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PersonalTemplateDto)
  personal?: PersonalTemplateDto;
}

export class ListSchedulesQuery {
  @IsOptional()
  @IsUUID()
  scopeId?: string;

  @IsOptional()
  @IsIn(['personal', 'shared', 'all'])
  kind?: 'personal' | 'shared' | 'all';
}

/** Posting a reviewed draft follows the normal M22/M31 path; omitted means "as drafted". */
export class PostOccurrenceDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => ExpenseInputDto)
  expense?: ExpenseInputDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PersonalEntryInputDto)
  personal?: PersonalEntryInputDto;
}
