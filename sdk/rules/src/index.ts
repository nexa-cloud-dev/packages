/** Security rules for Nexa: reads rules files and decides requests. It opens no file and no connection, and keeps nothing. */
import { parseRules, type Problem, type RulesKind } from './parser.ts';

export { decideRules, evaluateRules, isFirebaseRules, matchPattern, type RulesDecision, type RulesRequest } from './evaluate.ts';
export { parseRules, type ParsedRules, type Problem, type RulesKind } from './parser.ts';
export { rulesCaller, type AccountOfCaller, type TokenCaller } from './caller.ts';
export { answer, answerLater, provenDocuments, queryAccess, rulesQuery, type AskedQuery, type QueryQuestion } from './query.ts';
export { notInFirebaseResult, queryCases, QUERY_REFUSED, type QueryCondition } from './queryProof.ts';
export { fileQuestion, fileResource, isFirebaseStorageRules, type FileForRules } from './file.ts';
export { MOST_QUERY_WORK, MOST_WORK, type Budget } from './work.ts';

/** What is wrong with rules somebody wants to publish. Empty means they can be used. */
export function rulesProblems(text: string, kind: RulesKind = 'database'): Problem[] {
  const { rules, problems, firebase } = parseRules(text, kind);
  if (!firebase && !problems.length && !rules.length && text.trim()) return [{ line: 1, message: 'There is no rule in this text. Write for example: match /posts/{id} { allow read: if true; }' }];
  return problems;
}
export const problemsText = (list: Problem[]): string => list.slice(0, 5).map((p) => `Line ${p.line}: ${p.message}`).join('\n');
/** What Firebase would warn about: it does not stop the rules from being published. */
export const rulesWarnings = (text: string, kind: RulesKind = 'database'): Problem[] => parseRules(text, kind).warnings;
