/**
 * `vultro create` 生成项目的文件模板。
 *
 * 聊天室模板：Vite + React 前端，以及 Convex 消息与图片上传。
 * 所有函数都是纯字符串渲染，方便测试直接断言生成内容。
 */

/** 渲染 聊天室模板的 index.html。 */
export function renderChatIndexHtml(name: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name} · Vultro Chat</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;
}

/** 渲染 聊天室模板的 React 入口：连接当前站点的 /convex 后端。 */
export function renderChatMain(): string {
  return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "./App";
import "./styles.css";

/**
 * ${"The page and backend are served by the same Vite dev server / Nitro app, so the client connects to the current origin's /convex prefix. Use VITE_CONVEX_URL when they are deployed separately."}
 */
function resolveConvexUrl(): string {
  const injected = (
    import.meta as ImportMeta & {
      env?: Record<string, string | undefined>;
    }
  ).env?.VITE_CONVEX_URL;
  if (typeof injected === "string" && injected.length > 0) {
    return new URL(injected, window.location.origin).href;
  }
  return new URL("/convex", window.location.origin).href;
}

const client = new ConvexReactClient(resolveConvexUrl(), {
  skipConvexDeploymentUrlCheck: true,
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ConvexProvider client={client}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
`;
}

/** 渲染实时聊天室页面。 */
export function renderChatApp(): string {
  return `/** Join the realtime chat with a nickname. Text and images share the same message feed. */
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  useConvex,
  useConvexConnectionState,
  useMutation,
  useQuery,
} from "convex/react";
import { api } from "../convex/_generated/api";

const imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export default function App() {
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  return (
    <main className="room" aria-labelledby="room-title">
      <header className="room-header">
        <div>
          <p className="eyebrow">VULTRO · REALTIME</p>
          <h1 id="room-title">Chat room</h1>
        </div>
        {username ? <span className="identity">{username}</span> : null}
      </header>
      {username ? (
        <Chat username={username} />
      ) : (
        <div className="welcome">
          <form
            className="join"
            onSubmit={(event) => {
              event.preventDefault();
              setUsername(name.trim());
            }}
          >
            <h2>Welcome</h2>
            <p>Enter a nickname to chat and share images.</p>
            <label htmlFor="username">Nickname</label>
            <input
              id="username"
              autoComplete="nickname"
              value={name}
              maxLength={32}
              onChange={(event) => setName(event.target.value)}
              required
            />
            <button className="primary" disabled={!name.trim()}>
              Join chat
            </button>
          </form>
        </div>
      )}
    </main>
  );
}

/** Send text through a mutation, or send an image and its caption in one HTTP request. */
function Chat({ username }: { username: string }) {
  const client = useConvex();
  const { isWebSocketConnected: online } = useConvexConnectionState();
  const messages = useQuery(api.messages.list);
  const send = useMutation(api.messages.send);
  const [text, setText] = useState("");
  const [image, setImage] = useState<File>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  function followMessages() {
    if (pinned.current && feed.current)
      feed.current.scrollTop = feed.current.scrollHeight;
  }
  useEffect(followMessages, [messages]);

  function chooseImage(file: File | undefined) {
    if (!file) return;
    if (!imageTypes.includes(file.type) || !file.size || file.size > 5 * 1024 * 1024) {
      setError("Choose a PNG, JPEG, GIF, or WebP image up to 5 MB.");
      return;
    }
    setError("");
    setImage(file);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = text.trim();
    if ((!message && !image) || pending || !online) return;
    setPending(true);
    setError("");
    try {
      if (image) {
        const form = new FormData();
        form.set("username", username);
        form.set("text", message);
        form.set("image", image);
        // Append to the backend URL to preserve its mount prefix, such as /convex.
        const response = await fetch(
          client.url.replace(/\\/+$/, "") + "/_http/chat/image",
          {
            method: "POST",
            body: form,
          },
        );
        if (!response.ok) {
          const failure = await response.json().catch(() => null);
          throw new Error(failure?.error ?? "Could not send the image. Please try again.");
        }
      } else {
        await send({ username, text: message });
      }
      setText("");
      setImage(undefined);
      pinned.current = true;
      followMessages();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the message. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <div className="status" role="status" data-online={online}>
        {online ? "Connected" : "Connecting…"}
      </div>
      <div
        ref={feed}
        className="feed"
        role="log"
        aria-label="Chat messages"
        tabIndex={0}
        onScroll={({ currentTarget: pane }) => {
          // Do not jump to the bottom while the user is reading older messages.
          pinned.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
        }}
      >
        {!messages?.length ? (
          <p className="empty">
            {messages ? "No messages yet. Say hello!" : "Loading messages…"}
          </p>
        ) : (
          messages.map((message) => (
            <article className="message" key={message._id}>
              <span className="avatar" aria-hidden="true">
                {Array.from(message.username)[0]}
              </span>
              <div className="content">
                <header>
                  <strong>{message.username}</strong>{" "}
                  <time dateTime={new Date(message._creationTime).toISOString()}>
                    {time.format(message._creationTime)}
                  </time>
                </header>
                {message.text ? <p>{message.text}</p> : null}
                {message.image ? (
                  <img
                    loading="lazy"
                    src={new URL(message.image.url, client.url).href}
                    alt={message.image.name}
                    onLoad={followMessages}
                  />
                ) : null}
              </div>
            </article>
          ))
        )}
      </div>
      <form className="composer" onSubmit={submit} aria-label="Send a message">
        {image ? (
          <div className="attachment">
            <span>Attached: {image.name}</span>
            <button
              type="button"
              disabled={pending}
              onClick={() => setImage(undefined)}
            >
              Remove image
            </button>
          </div>
        ) : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        <label htmlFor="message">Message</label>
        <textarea
          id="message"
          rows={2}
          maxLength={2000}
          value={text}
          disabled={pending}
          onChange={(event) => setText(event.target.value)}
          placeholder="Type a message…"
        />
        <div className="actions">
          <input
            type="file"
            ref={fileInput}
            hidden
            accept={imageTypes.join(",")}
            onChange={(event) => {
              chooseImage(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }}
          />
          <button
            type="button"
            disabled={pending}
            onClick={() => fileInput.current?.click()}
          >
            Attach image
          </button>
          <button
            className="primary"
            disabled={pending || !online || (!text.trim() && !image)}
          >
            {pending ? "Sending…" : "Send"}
          </button>
        </div>
      </form>
    </>
  );
}
`;
}

/** 渲染聊天室响应式样式。 */
export function renderChatStyles(): string {
  return `/* The message feed scrolls independently of the composer. */
:root {
  color-scheme: light;
  font:
    16px/1.5 system-ui,
    sans-serif;
  color: #153733;
  background: #eff8f6;
  --muted: #4b6561;
  --border: #d6e5e2;
  --accent: #08685d;
}
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 20px;
}
#root {
  width: min(100%, 760px);
}
button,
input,
textarea {
  font: inherit;
}
:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.room {
  height: min(800px, calc(100dvh - 40px));
  min-height: 410px;
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  background: white;
  border: 1px solid var(--border);
  border-radius: 20px;
  overflow: hidden;
}
.room-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 18px 24px;
  border-bottom: 1px solid var(--border);
}
.eyebrow {
  margin: 0 0 4px;
  color: var(--accent);
  font-size: 0.75rem;
  font-weight: 750;
  letter-spacing: 0.14em;
}
h1,
h2 {
  line-height: 1.2;
  margin: 0;
}
h1 {
  font-size: 1.7rem;
}
.identity {
  max-width: 45%;
  overflow-wrap: anywhere;
  color: var(--accent);
  background: #e7f6f1;
  padding: 5px 12px;
  border-radius: 999px;
}
.welcome {
  grid-row: 2 / -1;
  display: grid;
  place-items: center;
  padding: 24px;
}
.join {
  width: min(100%, 360px);
  display: grid;
  gap: 12px;
}
.join p {
  margin: 0;
  color: var(--muted);
}
label {
  font-size: 0.875rem;
  font-weight: 650;
}
input:not([type="file"]),
textarea {
  width: 100%;
  padding: 9px 12px;
  border: 1px solid #8fa9a5;
  border-radius: 10px;
  color: inherit;
  background: #f9fcfb;
}
textarea {
  resize: vertical;
  min-height: 48px;
  max-height: 25vh;
}
button {
  min-height: 44px;
  padding: 8px 14px;
  border: 0;
  border-radius: 10px;
  font-weight: 650;
  background: #ecf6f3;
  color: #164f48;
  cursor: pointer;
}
button:disabled {
  cursor: default;
  opacity: 0.56;
}
.primary {
  background: var(--accent);
  color: white;
}
.status {
  padding: 7px 24px;
  color: var(--muted);
  font-size: 0.875rem;
  background: #f7fbfa;
}
.status::before {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #925213;
  content: "";
  margin-inline-end: 8px;
}
.status[data-online="true"]::before {
  background: #14836f;
}
.feed {
  overflow-y: auto;
  padding: 12px 24px;
}
.empty {
  color: var(--muted);
  text-align: center;
  margin: 36px 0;
}
.message {
  display: flex;
  gap: 10px;
  padding: 9px 0;
}
.avatar {
  display: grid;
  place-items: center;
  flex: 0 0 36px;
  height: 36px;
  background: #dff2ed;
  color: #17594e;
  border-radius: 12px;
  font-weight: 700;
}
.content {
  min-width: 0;
  overflow-wrap: anywhere;
}
.content time {
  color: var(--muted);
  font-size: 0.8rem;
  margin-inline-start: 6px;
}
.content p {
  margin: 4px 0;
  white-space: pre-wrap;
}
.content img {
  display: block;
  width: auto;
  max-width: min(100%, 360px);
  max-height: 280px;
  margin-top: 6px;
  border-radius: 10px;
  object-fit: contain;
}
.composer {
  display: grid;
  gap: 6px;
  padding: 12px 24px;
  border-top: 1px solid var(--border);
}
.actions,
.attachment {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.attachment {
  color: var(--muted);
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
.attachment button {
  flex: none;
}
.error {
  margin: 0;
  color: #a32121;
  font-size: 0.875rem;
}
@media (max-width: 560px) {
  body {
    padding: 0;
  }
  .room {
    height: 100dvh;
    border: 0;
    border-radius: 0;
  }
  .room-header,
  .status,
  .feed,
  .composer {
    padding-inline: 14px;
  }
}
`;
}

/** 渲染消息表定义。 */
export function renderChatSchema(): string {
  return `/** Messages for a single room, with text and an optional image reference. */
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    username: v.string(),
    text: v.string(),
    image: v.optional(v.object({ storageId: v.id("_storage"), name: v.string() })),
  }),
});
`;
}

/** 渲染聊天函数。 */
export function renderChatMessages(): string {
  return `/** Chat message subscriptions and writes. */
import { internalMutation, mutation, query } from "./_generated/server";
import { v } from "convex/values";

/** Both send paths use the same nickname and message length limits. */
export function messageFields(username: string, text: string) {
  const name = username.trim();
  const message = text.trim();
  if (!name || name.length > 32 || message.length > 2000) return null;
  return { username: name, text: message };
}

/** Subscribe to the latest 100 messages in chronological order. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const messages = await ctx.db.query("messages").order("desc").take(100);
    return Promise.all(
      messages.reverse().map(async ({ image, ...message }) => {
        const url = image ? await ctx.storage.getUrl(image.storageId) : null;
        return { ...message, image: image && url ? { url, name: image.name } : null };
      }),
    );
  },
});

/** Send a text message. The nickname is only a display name. */
export const send = mutation({
  args: { username: v.string(), text: v.string() },
  handler: async (ctx, { username, text }) => {
    const fields = messageFields(username, text);
    if (!fields?.text) throw new Error("Enter a valid nickname and a message of up to 2,000 characters.");
    return await ctx.db.insert("messages", fields);
  },
});

/** Called only after the HTTP action validates and stores the image. */
export const sendImage = internalMutation({
  args: {
    username: v.string(),
    text: v.string(),
    storageId: v.id("_storage"),
    name: v.string(),
  },
  handler: async (ctx, { username, text, storageId, name }) => {
    return await ctx.db.insert("messages", {
      username,
      text,
      image: { storageId, name },
    });
  },
});
`;
}

/** 渲染图片上传路由。 */
export function renderChatHttp(): string {
  return `/** Limit the request size and verify the image format before storing the file. */
import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { messageFields } from "./messages";

const maxImageSize = 5 * 1024 * 1024;
const maxRequestSize = maxImageSize + 32 * 1024;

/** Enforce the multipart size limit while streaming; do not trust Content-Length. */
async function readForm(request: Request): Promise<FormData | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxRequestSize) {
        await reader.cancel();
        return null;
      }
      chunks.push(new Uint8Array(value));
    }
    return await new Response(new Blob(chunks), {
      headers: request.headers,
    }).formData();
  } finally {
    reader.releaseLock();
  }
}

/** Detect the MIME type from the file signature rather than the extension or declared type. */
async function imageType(file: Blob): Promise<string | undefined> {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const starts = (signature: number[]) =>
    signature.every((byte, index) => bytes[index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  const header = new TextDecoder().decode(bytes);
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP") return "image/webp";
  return undefined;
}

const http = httpRouter();
http.route({
  path: "/chat/image",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const form = await readForm(request).catch(() => null);
    if (!form)
      return Response.json({ error: "The upload is invalid or exceeds the size limit." }, { status: 400 });
    const username = form.get("username");
    const text = form.get("text");
    const image = form.get("image");
    const fields =
      typeof username === "string" && typeof text === "string"
        ? messageFields(username, text)
        : null;
    if (!fields)
      return Response.json({ error: "The nickname or message length is invalid." }, { status: 400 });
    if (!(image instanceof File) || !image.size || image.size > maxImageSize) {
      return Response.json({ error: "Choose an image up to 5 MB." }, { status: 400 });
    }
    const type = await imageType(image);
    if (!type)
      return Response.json(
        { error: "Only PNG, JPEG, GIF, and WebP images are supported." },
        { status: 415 },
      );
    const storageId = await ctx.storage.store(new Blob([image], { type }));
    try {
      await ctx.runMutation(internal.messages.sendImage, {
        ...fields,
        storageId,
        name: image.name.trim().slice(0, 160) || "Chat image",
      });
    } catch (error) {
      // Remove the unreferenced file if sending fails, then preserve the original error.
      await ctx.storage.delete(storageId).catch(() => undefined);
      throw error;
    }
    return Response.json({ ok: true }, { status: 201 });
  }),
});

export default http;
`;
}
