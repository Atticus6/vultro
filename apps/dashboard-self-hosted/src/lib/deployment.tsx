import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ConvexProvider, ConvexReactClient, useQuery } from "convex/react";
import {
  checkDeploymentInfo,
  fetchCurrentDeployment,
  normalizeDeploymentUrl,
  type DeploymentCheckFailure,
  type DeploymentPermissions,
  type DeploymentTarget,
} from "./api";
import { useI18n } from "./i18n";
import { translate, type Locale } from "./i18n/messages";

/**
 * Deployment connection state for the dashboard.
 *
 * The self-hosted dashboard can connect to any deployment at runtime, so "which
 * one" is application state rather than a build-time constant. This provider:
 *
 * 1. finds initial credentials in sessionStorage / env vars / URL params / iframe messages;
 * 2. validates the URL + admin key with `/api/check_admin_key` + `/api/usage`;
 * 3. once validated, creates `ConvexReactClient` and calls `setAdminAuth` for all pages;
 * 4. clears storage and closes the WebSocket on logout.
 *
 * The admin key is written to `sessionStorage` only (gone when the tab closes), never
 * to localStorage and never to the URL; it is not printed in logs or error messages.
 */

const STORAGE_URL_KEY = "vultro.dashboard.deploymentUrl";
const STORAGE_KEY_KEY = "vultro.dashboard.adminKey";
const STORAGE_NAME_KEY = "vultro.dashboard.deploymentName";

type ConnectionStatus = "checking" | "unauthenticated" | "ready";

interface DeploymentContextValue {
  status: ConnectionStatus;
  target: DeploymentTarget | null;
  permissions: DeploymentPermissions;
  error: string | null;
  connect: (input: {
    deploymentUrl: string;
    adminKey: string;
    deploymentName?: string;
  }) => Promise<boolean>;
  disconnect: () => void;
}

const DeploymentContext = createContext<DeploymentContextValue | null>(null);

/** Read sessionStorage, returning "" when it fails (SSR / private mode). */
function readSession(key: string): string {
  try {
    return window.sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeSession(key: string, value: string): void {
  try {
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
  } catch {
    // sessionStorage may be unwritable in private mode; fall back to in-memory state.
  }
}

interface BootstrapCredentials {
  url: string;
  key: string;
  name?: string;
  /** Source, used to decide whether saved credentials should be overwritten. */
  source: "query" | "env" | "storage" | "iframe";
}

/**
 * Extract credentials from URL query params and remove them from the address bar.
 *
 * Credentials left in the address bar end up in browser history, screenshots and
 * chat logs, so `replaceState` clears them right after the first read; `url` / `key` are shorthands for manual debugging.
 */
function readQueryCredentials(): BootstrapCredentials | null {
  const params = new URLSearchParams(window.location.search);
  const url = params.get("deploymentUrl") ?? params.get("url") ?? "";
  const key = params.get("adminKey") ?? params.get("key") ?? "";
  const name = params.get("deploymentName") ?? undefined;
  if (!url && !key) return null;
  params.delete("deploymentUrl");
  params.delete("adminKey");
  params.delete("url");
  params.delete("key");
  params.delete("deploymentName");
  const search = params.toString();
  const next = `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`;
  window.history.replaceState({}, "", next);
  return { url, key, name, source: "query" };
}

function readEnvCredentials(): BootstrapCredentials | null {
  const url = (import.meta.env.VITE_DEPLOYMENT_URL as string | undefined) ?? "";
  const key = (import.meta.env.VITE_ADMIN_KEY as string | undefined) ?? "";
  if (!url || !key) return null;
  return {
    url,
    key,
    name: (import.meta.env.VITE_DEPLOYMENT_NAME as string | undefined) ?? undefined,
    source: "env",
  };
}

function readStoredCredentials(): BootstrapCredentials | null {
  const url = readSession(STORAGE_URL_KEY);
  const key = readSession(STORAGE_KEY_KEY);
  if (!url || !key) return null;
  return {
    url,
    key,
    name: readSession(STORAGE_NAME_KEY) || undefined,
    source: "storage",
  };
}

export function DeploymentProvider({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  const [status, setStatus] = useState<ConnectionStatus>("checking");
  const [target, setTarget] = useState<DeploymentTarget | null>(null);
  const [permissions, setPermissions] = useState<DeploymentPermissions>({
    allowedOps: [],
    isReadOnly: false,
  });
  const [error, setError] = useState<string | null>(null);
  // Stop React StrictMode's double effect from logging in twice / overwriting user input.
  const bootstrapped = useRef(false);

  const applyCredentials = useCallback(
    async (credentials: BootstrapCredentials): Promise<DeploymentCheckFailure | null> => {
      const normalized = normalizeDeploymentUrl(credentials.url);
      if (!normalized) {
        setError(failureMessage("invalid-url", locale));
        setStatus("unauthenticated");
        return "invalid-url";
      }
      setStatus("checking");
      setError(null);
      const result = await checkDeploymentInfo(normalized, credentials.key);
      if (!result.ok) {
        // Only clear the same credentials, so a value just typed is not wiped by an old request.
        clearStoredCredentials();
        setTarget(null);
        setStatus("unauthenticated");
        // Auto-login (query / env / storage / iframe) failures behave consistently: quietly
        // return to the login page without showing the previous attempt as a current-input error.
        setError(null);
        return result.reason;
      }
      writeSession(STORAGE_URL_KEY, normalized);
      writeSession(STORAGE_KEY_KEY, credentials.key);
      writeSession(STORAGE_NAME_KEY, credentials.name ?? "");
      setPermissions(result.permissions);
      setTarget({
        url: normalized,
        adminKey: credentials.key,
        ...(credentials.name ? { name: credentials.name } : {}),
      });
      setStatus("ready");
      return null;
    },
    [locale],
  );

  const connect = useCallback(
    async (input: {
      deploymentUrl: string;
      adminKey: string;
      deploymentName?: string;
    }): Promise<boolean> => {
      if (!input.adminKey.trim()) {
        setError(translate(locale, "deployment.adminKeyRequired"));
        return false;
      }
      if (!normalizeDeploymentUrl(input.deploymentUrl)) {
        setError(failureMessage("invalid-url", locale));
        return false;
      }
      const failure = await applyCredentials({
        url: input.deploymentUrl,
        key: input.adminKey,
        name: input.deploymentName,
        source: "query",
      });
      if (failure) {
        setError(failureMessage(failure, locale));
      }
      return failure === null;
    },
    [applyCredentials, locale],
  );

  const disconnect = useCallback(() => {
    clearStoredCredentials();
    setTarget(null);
    setPermissions({ allowedOps: [], isReadOnly: false });
    setStatus("unauthenticated");
    setError(null);
  }, []);

  useEffect(() => {
    if (bootstrapped.current) return;
    bootstrapped.current = true;

    const query = readQueryCredentials();
    const env = readEnvCredentials();
    const stored = readStoredCredentials();
    const initial = query ?? env ?? stored;
    if (initial) {
      void applyCredentials(initial);
      return;
    }

    // The official self-hosted dashboard's `build:export` mode tries to auto-login from
    // `/api/current_deployment` exposed by the CLI; off by default to avoid a 404 on every deployment.
    if (import.meta.env.VITE_USE_CURRENT_DEPLOYMENT_API === "true") {
      void fetchCurrentDeployment().then((current) => {
        if (!current) {
          setStatus("unauthenticated");
          return;
        }
        void applyCredentials({
          url: current.url,
          key: current.adminKey,
          name: current.name,
          source: "env",
        });
      });
      return;
    }

    setStatus("unauthenticated");
  }, [applyCredentials]);

  // Lets a parent window pass credentials to the dashboard inside an iframe via postMessage.
  // Protocol matches the official self-hosted dashboard: request first, then receive.
  useEffect(() => {
    window.parent.postMessage({ type: "dashboard-credentials-request" }, "*");
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        adminKey?: unknown;
        deploymentUrl?: unknown;
        deploymentName?: unknown;
      } | null;
      if (
        !data ||
        data.type !== "dashboard-credentials" ||
        typeof data.adminKey !== "string" ||
        typeof data.deploymentUrl !== "string"
      ) {
        return;
      }
      void applyCredentials({
        url: data.deploymentUrl,
        key: data.adminKey,
        name: typeof data.deploymentName === "string" ? data.deploymentName : undefined,
        source: "iframe",
      });
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [applyCredentials]);

  const value = useMemo<DeploymentContextValue>(
    () => ({ status, target, permissions, error, connect, disconnect }),
    [status, target, permissions, error, connect, disconnect],
  );

  return (
    <DeploymentContext.Provider value={value}>
      {target ? (
        <ConnectedDeployment target={target}>{children}</ConnectedDeployment>
      ) : (
        children
      )}
    </DeploymentContext.Provider>
  );
}

function clearStoredCredentials(): void {
  writeSession(STORAGE_URL_KEY, "");
  writeSession(STORAGE_KEY_KEY, "");
  writeSession(STORAGE_NAME_KEY, "");
}

/**
 * Create and own the Convex client.
 *
 * `setAdminAuth` must run before the component tree mounts: a page's `useQuery` subscribes
 * to `_system/frontend/*` immediately, and if auth arrives a beat late the server returns
 * a 403 first, making the logs page flash an error. It is set synchronously in `useMemo`
 * and the whole provider is rebuilt when `key` changes; the old client is closed by an effect.
 */
function ConnectedDeployment({
  target,
  children,
}: {
  target: DeploymentTarget;
  children: ReactNode;
}) {
  // The client is created in an effect rather than useMemo:
  //
  // React StrictMode mounts -> cleans up -> remounts the same component in development.
  // If cleanup `close()`s an instance cached by useMemo, the second mount receives
  // that already-closed client and every subscription reports "already been closed".
  // One instance per effect run, closed by its own cleanup, is the simplest semantics.
  const [client, setClient] = useState<ConvexReactClient | null>(null);

  useEffect(() => {
    const instance = new ConvexReactClient(target.url, {
      skipConvexDeploymentUrlCheck: true,
    });
    // `setAdminAuth` is the internal API used by the official dashboard (marked
    // @internal in the types but always present at runtime). A minimal structural
    // assertion instead of any means a rename in a future convex upgrade fails this line.
    (instance as unknown as { setAdminAuth(token: string): void }).setAdminAuth(
      target.adminKey,
    );
    setClient(instance);
    return () => {
      setClient(null);
      void instance.close();
    };
  }, [target.url, target.adminKey]);

  if (!client) return null;
  return <ConvexProvider client={client}>{children}</ConvexProvider>;
}

/**
 * Turn a login failure reason into advice the user can act on.
 *
 * It used to show "invalid URL or admin key" for everything, while the most common
 * real cause is a local deployment without `VULTRO_TRUST_LOCALHOST=true`, where
 * changing the key cannot help. Each reason now suggests its own investigation path.
 */
function failureMessage(reason: DeploymentCheckFailure, locale: Locale): string {
  switch (reason) {
    case "invalid-url":
      return translate(locale, "deployment.invalidUrl");
    case "unauthorized":
      return translate(locale, "deployment.unauthorized");
    case "unreachable":
      return translate(locale, "deployment.unreachable");
  }
}

/** Read the deployment connection context; must be used inside `DeploymentProvider`. */
export function useDeployment(): DeploymentContextValue {
  const value = useContext(DeploymentContext);
  if (!value) {
    throw new Error("useDeployment must be used inside DeploymentProvider.");
  }
  return value;
}

/**
 * Subscribe to a system UDF.
 *
 * System functions have no codegen output, so paths are strings. Doing the type
 * assertion once here keeps `as never` out of every page; params default to `{}`
 * because almost every system query takes none.
 */
export function useSystemQuery<T>(
  path: string,
  args?: Record<string, unknown>,
): T | undefined {
  const queryArgs = useMemo(() => args ?? {}, [JSON.stringify(args ?? {})]);
  return useQuery(path as never, queryArgs as never) as T | undefined;
}
