import { IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';

export class CreateInviteDto {
  /** Proposed default 7 days; at most 30. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  expiresInDays?: number;
}

export class InviteTokenDto {
  /** The raw token or the full invite link. */
  @IsString()
  @Length(20, 512)
  token: string;
}
