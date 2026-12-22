import { IsOptional, IsString, Length, Matches } from 'class-validator';

export class BootstrapDto {
  /** Optional on return visits; required (or taken from Google) for a new account. */
  @IsOptional()
  @IsString()
  @Length(1, 80)
  displayName?: string;
}

export class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @Length(1, 80)
  displayName?: string;

  /** BR-02: format check only. A UPI ID is never proof of ownership. */
  @IsOptional()
  @Matches(/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/, { message: 'Invalid UPI ID format' })
  upiId?: string | null;
}
