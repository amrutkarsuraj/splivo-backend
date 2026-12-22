import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Min, MaxLength } from 'class-validator';

export const GROUP_TYPES = ['FLAT', 'TRIP', 'COUPLE', 'FAMILY', 'EVENT', 'CUSTOM'] as const;
export type GroupType = (typeof GROUP_TYPES)[number];

export class CreateGroupDto {
  @IsString()
  @Length(1, 80)
  name: string;

  @IsIn(GROUP_TYPES)
  groupType: GroupType;
}

export class UpdateGroupDto {
  @IsOptional()
  @IsString()
  @Length(1, 80)
  name?: string;

  @IsOptional()
  @IsIn(GROUP_TYPES)
  groupType?: GroupType;

  @IsOptional()
  @IsBoolean()
  simplifyDebts?: boolean;

  @IsInt()
  @Min(0)
  expectedRevision: number;
}

export class ChangeRoleDto {
  @IsIn(['ADMIN', 'MEMBER'])
  role: 'ADMIN' | 'MEMBER';
}

export class RemoveMemberDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class TransferOwnershipDto {
  @IsUUID()
  toMembershipId: string;
}

export class ListGroupsQuery {
  @IsOptional()
  @IsIn(['active', 'archived'])
  status?: 'active' | 'archived';
}
