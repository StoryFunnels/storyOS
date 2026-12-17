import { createZodDto } from 'nestjs-zod';
import {
  acceptInviteSchema,
  inviteDetailsResponseSchema,
  createInviteSchema,
  updateInviteSchema,
  createSpaceSchema,
  deleteSpaceSchema,
  createWorkspaceSchema,
  updateMemberSchema,
  updateSpaceSchema,
  updateWorkspaceSchema,
  workspaceAdminViewSchema,
  workspaceGuestViewSchema,
  workspaceMemberViewSchema,
} from '@storyos/schemas';

export class CreateWorkspaceDto extends createZodDto(createWorkspaceSchema) {}
export class UpdateWorkspaceDto extends createZodDto(updateWorkspaceSchema) {}
export class CreateSpaceDto extends createZodDto(createSpaceSchema) {}
export class UpdateSpaceDto extends createZodDto(updateSpaceSchema) {}
/** #417 — the typed-name guard for the largest destructive action in the product. */
export class DeleteSpaceDto extends createZodDto(deleteSpaceSchema) {}
export class CreateInviteDto extends createZodDto(createInviteSchema) {}
export class UpdateInviteDto extends createZodDto(updateInviteSchema) {}
export class AcceptInviteDto extends createZodDto(acceptInviteSchema) {}
export class UpdateMemberDto extends createZodDto(updateMemberSchema) {}
/** Ticket #1302 — response shape of the unauthenticated invite-details read (documents the OpenAPI; the pipe does not run on responses). */
export class InviteDetailsResponseDto extends createZodDto(inviteDetailsResponseSchema) {}
/** Ticket #1446 - what a workspace read answers: ONE of these three, by the caller's role (documents the OpenAPI; the pipe does not run on responses). */
export class WorkspaceGuestViewDto extends createZodDto(workspaceGuestViewSchema) {}
export class WorkspaceMemberViewDto extends createZodDto(workspaceMemberViewSchema) {}
export class WorkspaceAdminViewDto extends createZodDto(workspaceAdminViewSchema) {}
