import { createClient, type User as SupabaseAuthUser } from "@supabase/supabase-js";
import type { Database } from "./types";

type JsonRecord = Record<string, unknown>;

export type AuthUser = {
  id: string;
  email: string;
  phone?: string | null;
  created_at?: string;
  user_metadata?: JsonRecord;
};

export type AuthSession = {
  access_token: string;
  expires_at: string;
  user: AuthUser;
};

type AuthChangeEvent = "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED";

type QueryFilter =
  | { op: "eq" | "gte" | "lte"; column: string; value: unknown }
  | { op: "in"; column: string; value: unknown[] }
  | { op: "or"; expression: string };

type QueryOrder = {
  column: string;
  ascending: boolean;
};

type ApiEnvelope<T> = {
  data: T | null;
  error: ApiError | null;
  count?: number | null;
};

class ApiError extends Error {
  status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const SESSION_STORAGE_KEY = "electricpmr.cloudflare.session";
const SUPABASE_URL = String(import.meta.env.VITE_SUPABASE_URL || "https://nphnnbodnbanvhhofpbz.supabase.co").trim();
const SUPABASE_PUBLISHABLE_KEY = String(import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5waG5uYm9kbmJhbnZoaG9mcGJ6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjkzODc1MjIsImV4cCI6MjA4NDk2MzUyMn0.N4XaW2ezMpWxGwODAXt9QaeSCQSWIG8FiqE9CDaWDsw").trim();
// Astro exposes only PUBLIC_* variables to browser code.  The API origin is
// intentionally public (it is not a credential), while tokens remain in the
// Authorization header and never in the build-time environment.
const RAW_API_BASE_URL = String(import.meta.env.PUBLIC_API_BASE_URL || "").trim();
const API_BASE_URL = RAW_API_BASE_URL.replace(/\/+$/, "").replace(/\/api$/, "");
// `/api` is the production same-origin proxy. It normalizes to an empty
// origin so URLs remain `/api/...`, but it must still select the Worker auth
// implementation instead of falling back to the legacy Supabase session.
const USE_CLOUDFLARE_API = RAW_API_BASE_URL.length > 0;

const authSubscribers = new Set<(event: AuthChangeEvent, session: AuthSession | null) => void>();

const isBrowser = typeof window !== "undefined";

const buildApiUrl = (path: string) => {
  if (!API_BASE_URL) return path;
  return `${API_BASE_URL}${path}`;
};

export const getWorkerApiUrl = buildApiUrl;

const getPublicOrigin = () => {
  if (!isBrowser) return "";
  if (!API_BASE_URL) return window.location.origin;

  const url = new URL(API_BASE_URL, window.location.origin);
  return `${url.protocol}//${url.host}`;
};

const readStoredSession = (): AuthSession | null => {
  if (!isBrowser) return null;

  const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as AuthSession;
  } catch {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
    return null;
  }
};

const persistStoredSession = (session: AuthSession | null) => {
  if (!isBrowser) return;

  if (session) {
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } else {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  }
};

const writeStoredSession = (session: AuthSession | null, event: AuthChangeEvent) => {
  persistStoredSession(session);

  authSubscribers.forEach((subscriber) => subscriber(event, session));
};

const parseErrorMessage = (payload: unknown, fallback: string) => {
  if (typeof payload === "string" && payload.trim()) {
    if (payload.includes("NOT_FOUND") || payload.includes("<!DOCTYPE") || payload.includes("<html")) {
      return fallback;
    }
    return payload;
  }
  if (payload && typeof payload === "object") {
    const errorPayload = payload as Record<string, unknown>;
    const directMessage = errorPayload.error;
    if (typeof directMessage === "string" && directMessage.trim()) return directMessage;
    const nestedMessage = errorPayload.message;
    if (typeof nestedMessage === "string" && nestedMessage.trim()) return nestedMessage;
  }

  return fallback;
};

const request = async <T>(
  path: string,
  init: RequestInit = {},
  options: { auth?: boolean } = {},
): Promise<ApiEnvelope<T>> => {
  const headers = new Headers(init.headers || {});
  const includeAuth = options.auth !== false;
  const session = readStoredSession();

  if (includeAuth && session?.access_token) {
    headers.set("Authorization", `Bearer ${session.access_token}`);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20_000);
  let response: Response;
  try {
    response = await fetch(buildApiUrl(path), {
      ...init,
      headers,
      signal: init.signal || controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }

  const contentType = response.headers.get("content-type") || "";
  const isJson = contentType.includes("application/json");
  const payload = isJson ? await response.json() : await response.text();

  if (!response.ok) {
    if (response.status === 401 && includeAuth && session) {
      writeStoredSession(null, "SIGNED_OUT");
    }

    return {
      data: null,
      error: new ApiError(
        parseErrorMessage(payload, `Request failed with status ${response.status}`),
        response.status,
      ),
    };
  }

  if (payload && typeof payload === "object" && "data" in (payload as Record<string, unknown>)) {
    const envelope = payload as { data: T | null; count?: number | null };
    return {
      data: envelope.data ?? null,
      error: null,
      count: envelope.count ?? null,
    };
  }

  return {
    data: (payload as T) ?? null,
    error: null,
  };
};

const requestJson = async <T>(
  path: string,
  method: string,
  body?: unknown,
  options: { auth?: boolean } = {},
) => {
  return request<T>(
    path,
    {
      method,
      headers: {
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    options,
  );
};

const resolveSession = async (): Promise<AuthSession | null> => {
  const storedSession = readStoredSession();
  if (!storedSession?.access_token) return null;

  const { data, error } = await requestJson<AuthSession>("/api/auth/session", "GET");
  if (error) {
    if (error.status === 401) {
      writeStoredSession(null, "SIGNED_OUT");
      return null;
    }
    return storedSession;
  }

  if (!data) {
    writeStoredSession(null, "SIGNED_OUT");
    return null;
  }

  persistStoredSession(data);
  return data;
};

class QueryBuilder implements PromiseLike<ApiEnvelope<any>> {
  private action: "select" | "insert" | "update" | "delete" | "upsert" = "select";
  private selectColumns = "*";
  private selectOptions: { count?: string; head?: boolean } = {};
  private returningColumns: string | null = null;
  private filters: QueryFilter[] = [];
  private orders: QueryOrder[] = [];
  private limitValue: number | null = null;
  private rangeStartValue: number | null = null;
  private rangeEndValue: number | null = null;
  private payload: unknown = null;
  private conflictColumns: string[] = [];
  private wantsSingle = false;
  private allowsEmptySingle = false;

  constructor(private readonly table: string) {}

  select(columns = "*", options: { count?: string; head?: boolean } = {}) {
    if (this.action === "select") {
      this.selectColumns = columns;
      this.selectOptions = options;
    } else {
      this.returningColumns = columns;
    }

    return this;
  }

  insert(values: unknown) {
    this.action = "insert";
    this.payload = values;
    return this;
  }

  update(values: unknown) {
    this.action = "update";
    this.payload = values;
    return this;
  }

  delete() {
    this.action = "delete";
    return this;
  }

  upsert(values: unknown, options: { onConflict?: string } = {}) {
    this.action = "upsert";
    this.payload = values;
    this.conflictColumns = String(options.onConflict || "")
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push({ op: "eq", column, value });
    return this;
  }

  gte(column: string, value: unknown) {
    this.filters.push({ op: "gte", column, value });
    return this;
  }

  lte(column: string, value: unknown) {
    this.filters.push({ op: "lte", column, value });
    return this;
  }

  ["in"](column: string, value: unknown[]) {
    this.filters.push({ op: "in", column, value });
    return this;
  }

  or(expression: string) {
    this.filters.push({ op: "or", expression });
    return this;
  }

  order(column: string, options: { ascending?: boolean } = {}) {
    this.orders.push({ column, ascending: options.ascending !== false });
    return this;
  }

  limit(value: number) {
    this.limitValue = value;
    return this;
  }

  range(from: number, to: number) {
    this.rangeStartValue = Math.max(0, Math.trunc(from));
    this.rangeEndValue = Math.max(this.rangeStartValue, Math.trunc(to));
    return this;
  }

  single() {
    this.wantsSingle = true;
    this.allowsEmptySingle = false;
    return this;
  }

  maybeSingle() {
    this.wantsSingle = true;
    this.allowsEmptySingle = true;
    return this;
  }

  private applySupabaseFilters(query: any) {
    for (const filter of this.filters) {
      if (filter.op === "or") {
        query = query.or(filter.expression);
      } else if (filter.op === "in") {
        query = query.in(filter.column, filter.value);
      } else {
        query = query[filter.op](filter.column, filter.value);
      }
    }
    return query;
  }

  private finalize(rows: unknown, count?: number | null): ApiEnvelope<any> {
    if (!this.wantsSingle) {
      return {
        data: rows,
        error: null,
        count: count ?? null,
      };
    }

    if (!Array.isArray(rows)) {
      return {
        data: rows,
        error: rows === null && !this.allowsEmptySingle ? new ApiError("Row not found", 404) : null,
        count: count ?? null,
      };
    }

    if (rows.length === 0) {
      return {
        data: null,
        error: this.allowsEmptySingle ? null : new ApiError("Row not found", 404),
        count: count ?? null,
      };
    }

    return {
      data: rows[0],
      error: null,
      count: count ?? null,
    };
  }

  private async executeSelect() {
    if (!USE_CLOUDFLARE_API && supabaseClient) {
      let query: any = supabaseClient
        .from(this.table as any)
        .select(this.selectColumns, {
          count: this.selectOptions.count as any,
          head: this.selectOptions.head,
        });
      query = this.applySupabaseFilters(query);
      for (const order of this.orders) {
        query = query.order(order.column, { ascending: order.ascending });
      }
      if (this.rangeStartValue !== null && this.rangeEndValue !== null) {
        query = query.range(this.rangeStartValue, this.rangeEndValue);
      } else if (this.limitValue !== null) {
        query = query.limit(this.limitValue);
      }
      if (this.wantsSingle) {
        query = this.allowsEmptySingle ? query.maybeSingle() : query.single();
      }
      const { data, error, count } = await query;
      if (error) return { data: null, error, count: count ?? null };
      if (this.selectOptions.head) return { data: null, error: null, count: count ?? null };
      return { data: data ?? (this.wantsSingle ? null : []), error: null, count: count ?? null };
    }

    const { data, error, count } = await requestJson<any[]>(
      "/api/db/select",
      "POST",
      {
        table: this.table,
        columns: this.selectColumns,
        filters: this.filters,
        orderBy: this.orders,
        limit: this.rangeStartValue !== null && this.rangeEndValue !== null
          ? this.rangeEndValue - this.rangeStartValue + 1
          : this.limitValue,
        offset: this.rangeStartValue ?? 0,
        count: this.selectOptions.count,
        head: this.selectOptions.head,
      },
    );

    if (error) return { data: null, error, count: count ?? null };
    if (this.selectOptions.head) {
      return { data: null, error: null, count: count ?? null };
    }

    return this.finalize(data || [], count);
  }

  private async executeMutation() {
    if (!USE_CLOUDFLARE_API && supabaseClient) {
      let query: any;
      if (this.action === "insert") {
        query = supabaseClient.from(this.table as any).insert(this.payload as any);
      } else if (this.action === "update") {
        query = supabaseClient.from(this.table as any).update(this.payload as any);
      } else if (this.action === "delete") {
        query = supabaseClient.from(this.table as any).delete();
      } else {
        query = supabaseClient.from(this.table as any).upsert(this.payload as any, {
          onConflict: this.conflictColumns.join(","),
        });
      }
      query = this.applySupabaseFilters(query);
      if (this.returningColumns) query = query.select(this.returningColumns);
      if (this.wantsSingle) {
        query = this.allowsEmptySingle ? query.maybeSingle() : query.single();
      }
      const { data, error } = await query;
      if (error) return { data: null, error, count: null };
      if (!this.returningColumns) return { data: null, error: null, count: null };
      return {
        data: this.wantsSingle ? data : (data ?? []),
        error: null,
        count: null,
      };
    }

    const endpointMap = {
      insert: "/api/db/insert",
      update: "/api/db/update",
      delete: "/api/db/delete",
      upsert: "/api/db/upsert",
    } as const;

    const { data, error } = await requestJson<any[]>(
      endpointMap[this.action],
      "POST",
      {
        table: this.table,
        values: this.payload,
        filters: this.filters,
        returning: this.returningColumns,
        onConflict: this.conflictColumns,
      },
    );

    if (error) return { data: null, error, count: null };
    if (!this.returningColumns) {
      return { data: null, error: null, count: null };
    }

    return this.finalize(data || [], null);
  }

  async then<TResult1 = ApiEnvelope<any>, TResult2 = never>(
    onfulfilled?: ((value: ApiEnvelope<any>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const result =
      this.action === "select" ? await this.executeSelect() : await this.executeMutation();

    if (result.error && onrejected) {
      return Promise.resolve(onrejected(result.error));
    }

    if (onfulfilled) {
      return Promise.resolve(onfulfilled(result));
    }

    return result as TResult1 | TResult2;
  }
}

const auth = {
  async getSession() {
    const session = await resolveSession();
    return {
      data: { session },
      error: null,
    };
  },

  async getUser() {
    const session = await resolveSession();
    return {
      data: { user: session?.user ?? null },
      error: null,
    };
  },

  async signInWithPassword(credentials: { email?: string; phone?: string; login?: string; password: string }) {
    const rawIdentifier = (credentials.email || credentials.phone || credentials.login || "").trim();

    const { data, error } = await requestJson<AuthSession>(
      "/api/auth/signin",
      "POST",
      { ...credentials, email: rawIdentifier },
      { auth: false },
    );

    if (!error && data) {
      writeStoredSession(data, "SIGNED_IN");
      return {
        data: { session: data, user: data.user },
        error: null,
      };
    }

    if (error && (error.status === 404 || !USE_CLOUDFLARE_API) && supabaseClient) {
      const isEmailAddress = rawIdentifier.includes("@");
      const supabaseRes = isEmailAddress
        ? await supabaseClient.auth.signInWithPassword({
            email: rawIdentifier,
            password: credentials.password,
          })
        : await supabaseClient.auth.signInWithPassword({
            phone: rawIdentifier,
            password: credentials.password,
          });

      if (!supabaseRes.error && supabaseRes.data.session && supabaseRes.data.user) {
        const user = supabaseRes.data.user;
        const authSession: AuthSession = {
          access_token: supabaseRes.data.session.access_token,
          expires_at: new Date(Date.now() + (supabaseRes.data.session.expires_in || 3600) * 1000).toISOString(),
          user: {
            id: user.id,
            email: user.email || "",
            phone: user.phone || null,
            created_at: user.created_at,
            user_metadata: user.user_metadata || {},
          },
        };
        writeStoredSession(authSession, "SIGNED_IN");
        return {
          data: { session: authSession, user: authSession.user },
          error: null,
        };
      }

      if (supabaseRes.error) {
        const msg = supabaseRes.error.message;
        const cleanMsg =
          msg.includes("Invalid login credentials") ||
          msg.includes("Phone logins are disabled") ||
          msg.includes("User not found")
            ? "Неверный email, телефон или пароль"
            : msg;

        return {
          data: null,
          error: new ApiError(cleanMsg, supabaseRes.error.status || 401),
        };
      }
    }

    const cleanMsg = error
      ? (error.message.includes("NOT_FOUND") || error.message.includes("404") || error.message.includes("Request failed")
          ? "Неверный email, телефон или пароль"
          : error.message)
      : "Не удалось авторизоваться";

    return {
      data: null,
      error: new ApiError(cleanMsg, error?.status || 401),
    };
  },

  async signUp(payload: {
    email: string;
    password: string;
    options?: { data?: JsonRecord };
  }) {
    const { data, error } = await requestJson<AuthSession>(
      "/api/auth/signup",
      "POST",
      payload,
      { auth: false },
    );

    if (!error && data) {
      writeStoredSession(data, "SIGNED_IN");
    }

    return {
      data: data ? { session: data, user: data.user } : { session: null, user: null },
      error,
    };
  },

  async signOut() {
    await requestJson("/api/auth/signout", "POST");
    writeStoredSession(null, "SIGNED_OUT");

    return {
      error: null,
    };
  },

  onAuthStateChange(callback: (event: AuthChangeEvent, session: AuthSession | null) => void) {
    authSubscribers.add(callback);

    return {
      data: {
        subscription: {
          unsubscribe: () => {
            authSubscribers.delete(callback);
          },
        },
      },
    };
  },

  async changePassword(currentPassword: string, newPassword: string) {
    const { data, error } = await requestJson<{ message: string }>(
      "/api/auth/change-password",
      "POST",
      { currentPassword, newPassword },
      { auth: true }
    );

    return { data, error };
  },

  async updateUser(attributes: { password?: string; currentPassword?: string }) {
    if (attributes.password) {
      return this.changePassword(attributes.currentPassword || "", attributes.password);
    }
    return { data: null, error: null };
  },
};

const functions = {
  async invoke<T = any>(name: string, options: { body?: unknown } = {}) {
    const { data, error } = await requestJson<T>(
      `/api/functions/${name}`,
      "POST",
      options.body ?? {},
      { auth: name !== "send-request-notification" },
    );

    return { data, error };
  },
};

const storage = {
  from(bucket: string) {
    return {
      async upload(
        path: string,
        file: File,
        options: { cacheControl?: string; upsert?: boolean } = {},
      ) {
        const formData = new FormData();
        formData.append("file", file);

        const session = readStoredSession();
        const headers = new Headers();
        if (session?.access_token) {
          headers.set("Authorization", `Bearer ${session.access_token}`);
        }

        const response = await fetch(
          buildApiUrl(
            `/api/storage/${bucket}/upload?path=${encodeURIComponent(path)}&upsert=${options.upsert ? "1" : "0"}&cacheControl=${encodeURIComponent(options.cacheControl || "3600")}`,
          ),
          {
            method: "POST",
            body: formData,
            headers,
          },
        );

        if (!response.ok) {
          const payload = response.headers.get("content-type")?.includes("application/json")
            ? await response.json()
            : await response.text();

          return {
            data: null,
            error: new ApiError(
              parseErrorMessage(payload, "Upload failed"),
              response.status,
            ),
          };
        }

        return { data: { path }, error: null };
      },

      getPublicUrl(path: string) {
        return {
          data: {
            publicUrl: `${getPublicOrigin()}/files/${bucket}/${path}`,
          },
        };
      },

      async remove(paths: string[]) {
        const { error } = await requestJson(
          `/api/storage/${bucket}/remove`,
          "POST",
          { paths },
        );

        return { data: null, error };
      },
    };
  },
};

const cloudflareClient = {
  auth,
  functions,
  storage,
  from(table: string) {
    return new QueryBuilder(table);
  },
  async rpc<T = any>(name: string, args: JsonRecord = {}) {
    const { data, error } = await requestJson<T>(`/api/rpc/${name}`, "POST", args);
    return { data, error };
  },
  channel(name: string) {
    return {
      name,
      on() {
        return this;
      },
      subscribe() {
        return this;
      },
    };
  },
  removeChannel() {
    return null;
  },
};

const supabaseClient =
  SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY
    ? createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: {
          storage: typeof window !== "undefined" ? window.localStorage : undefined,
          persistSession: true,
          autoRefreshToken: true,
        },
      })
    : null;

export const supabase = cloudflareClient;

export type User = AuthUser | SupabaseAuthUser;
