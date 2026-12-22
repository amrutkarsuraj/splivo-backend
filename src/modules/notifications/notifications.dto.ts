import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, Min, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class RegisterDeviceDto {
  @IsString()
  @Length(20, 4096)
  token: string;

  @IsIn(['ANDROID', 'IOS'])
  platform: 'ANDROID' | 'IOS';
}

export class ListNotificationsQuery {
  @IsOptional()
  @IsString()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** M44: notification preferences and timezone. */
export class UpdatePreferencesDto {
  @IsOptional()
  @IsBoolean()
  pushEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  remindersEnabled?: boolean;

  /** "HH:MM" local time, or null to turn quiet hours off. Set both or neither. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(HHMM)
  quietStart?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Matches(HHMM)
  quietEnd?: string | null;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  timezone?: string;
}
