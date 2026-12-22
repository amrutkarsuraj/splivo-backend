import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, Min } from 'class-validator';

const PAISE = /^(0|[1-9][0-9]{0,17})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The fields a private record and a personal recurring template share. */
export class PersonalTemplateDto {
  @IsIn(['INCOME', 'EXPENSE'])
  kind: 'INCOME' | 'EXPENSE';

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
}

/** M31: positive INR with an explicit INCOME/EXPENSE type (BR-44). */
export class PersonalEntryInputDto extends PersonalTemplateDto {
  @Matches(DATE, { message: 'entryDate must be YYYY-MM-DD' })
  entryDate: string;

  /** BR-44: a likely duplicate is a warning; send true to save it anyway. */
  @IsOptional()
  @IsBoolean()
  allowDuplicate?: boolean;
}

export class UpdatePersonalEntryDto extends PersonalTemplateDto {
  @Matches(DATE, { message: 'entryDate must be YYYY-MM-DD' })
  entryDate: string;

  @IsInt()
  @Min(1)
  expectedRevision: number;
}

export class ListPersonalQuery {
  @IsOptional()
  @Matches(DATE)
  from?: string;

  @IsOptional()
  @Matches(DATE)
  to?: string;

  @IsOptional()
  @IsIn(['INCOME', 'EXPENSE'])
  kind?: 'INCOME' | 'EXPENSE';

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;
}

export class PersonalSummaryQuery {
  @Matches(DATE)
  from: string;

  @Matches(DATE)
  to: string;

  /** M30 optional view: add my allocated share of group expenses (never group totals or repayments). */
  @IsOptional()
  @IsIn(['true', 'false'])
  includeShared?: 'true' | 'false';
}
