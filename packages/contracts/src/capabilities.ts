export type { DatabaseService } from './database.js';

export interface PermissionService {
  has(permission: string): boolean;
  require(permission: string): void;
  list(): readonly string[];
}
