/**
 * Platform admin overview. Mirrors api/src/modules/admin/admin.service.ts.
 */
import { apiFetch } from './api';

export interface AdminTotals {
  users: number;
  usersLast7Days: number;
  workspaces: number;
  documents: number;
  documentsLast7Days: number;
  documentsInBin: number;
  storageBytes: number;
  aiTokens: number;
  externalShares: number;
  apiKeys: number;
  pendingInvitations: number;
}

export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  isActive: boolean;
  plan: string;
  planSource: string | null;
  planRenewsAt: string | null;
  aiActionsUsed: number;
  aiActionsIncluded: number;
  joinedAt: string;
  signupSource: string | null;
  lastActiveAt: string | null;
  workspaces: { id: string; name: string; role: string; plan: string }[];
  documents: number;
  documentsInBin: number;
  storageBytes: number;
  aiTokens: number;
}

export interface AdminWorkspaceRow {
  id: string;
  name: string;
  type: string;
  plan: string;
  ownerEmail: string | null;
  members: number;
  documents: number;
  documentsInBin: number;
  storageBytes: number;
  aiTokens: number;
  createdAt: string;
  lastActivityAt: string | null;
}

export interface AdminActivityRow {
  id: string;
  at: string;
  who: string;
  workspace: string;
  action: string;
  entityType: string;
  detail: string | null;
}

export interface AdminOverview {
  generatedAt: string;
  totals: AdminTotals;
  signupsByDay: { day: string; count: number }[];
  signupsBySource: { source: string; count: number }[];
  users: AdminUserRow[];
  workspaces: AdminWorkspaceRow[];
  recentActivity: AdminActivityRow[];
}

export function fetchAdminOverview(): Promise<AdminOverview> {
  return apiFetch<AdminOverview>('/api/v1/admin/overview');
}

/** Give a person a plan without payment, optionally for a number of months. */
export function setUserPlan(userId: string, plan: string, months?: number): Promise<{ plan: string; renewsAt: string | null }> {
  return apiFetch(`/api/v1/admin/users/${encodeURIComponent(userId)}/plan`, {
    method: 'PATCH',
    body: JSON.stringify(months ? { plan, months } : { plan }),
  });
}

// ---- promo codes ---------------------------------------------------- //

export interface PromoCodeRow {
  id: string;
  code: string;
  plan: string;
  months: number;
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  note: string | null;
  disabledAt: string | null;
  createdAt: string;
  redemptions: { email: string; redeemedAt: string; planUntil: string }[];
}

export interface CreatePromoCodesInput {
  plan: 'PERSONAL' | 'BUSINESS' | 'TEAM';
  months: number;
  count?: number;
  maxUses?: number;
  expiresAt?: string;
  note?: string;
  code?: string;
}

export function fetchPromoCodes(): Promise<PromoCodeRow[]> {
  return apiFetch<PromoCodeRow[]>('/api/v1/admin/promo-codes');
}

export function createPromoCodes(input: CreatePromoCodesInput): Promise<PromoCodeRow[]> {
  return apiFetch<PromoCodeRow[]>('/api/v1/admin/promo-codes', { method: 'POST', body: JSON.stringify(input) });
}

export function disablePromoCode(id: string): Promise<PromoCodeRow> {
  return apiFetch<PromoCodeRow>(`/api/v1/admin/promo-codes/${encodeURIComponent(id)}/disable`, { method: 'POST' });
}

// ---- AI providers ------------------------------------------------------ //

export interface AiProviderStatus {
  provider: 'anthropic' | 'mistral' | 'openai';
  label: string;
  configured: boolean;
  primary: boolean;
  state: 'ok' | 'down' | 'unconfigured';
  downUntil: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  calls: number;
  failures: number;
  rescues: number;
}

/** Which AI providers have keys, which is answering, and what failed lately. */
export function fetchAiProviders(): Promise<{ order: string[]; providers: AiProviderStatus[] }> {
  return apiFetch('/api/v1/admin/ai/providers');
}
