import { isFirebaseRules, type RulesRequest } from './evaluate.ts';

export interface FileForRules { name: string; size: number; contentType: string; createdAt?: string; updatedAt: string; metadata?: Record<string, string>; md5Hash?: string }

/** What rules see as `resource` for a file. Rules made for Firebase see what Firebase has. */
export function fileResource(bucket: string, f: FileForRules, firebase: boolean): Record<string, unknown> {
  return {
    name: f.name, size: f.size, contentType: f.contentType, updated: f.updatedAt,
    ...(firebase ? { bucket, timeCreated: f.createdAt || f.updatedAt, metadata: f.metadata || {}, ...(f.md5Hash ? { md5Hash: f.md5Hash } : {}) } : {}),
  };
}
/** The path of a file in storage rules: match /b/{bucket}/o/{name}. */
export const fileQuestion = (rulesText: string, bucket: string, operation: RulesRequest['operation'], name: string): Pick<RulesRequest, 'rulesText' | 'kind' | 'operation' | 'path'> =>
  ({ rulesText, kind: 'storage', operation, path: `b/${bucket}/o/${name}` });
export const isFirebaseStorageRules = (text: string): boolean => isFirebaseRules(text, 'storage');
