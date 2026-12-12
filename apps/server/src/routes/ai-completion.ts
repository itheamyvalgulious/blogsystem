import { Router, type Request, type Response } from "express";

import {
  completeAiInline,
  inspectAntigravityAcp,
  loadAiCompletionConfig,
  proofreadAiParagraph,
  resolveAiCompletionStatus,
  saveAiCompletionConfig,
  streamAiInlineCompletion,
  testAiConnection,
  triggerAntigravityAcpLogin,
  triggerAntigravityAcpUpgrade
} from "../ai-completion-service.js";
import {
  getOpenCodeGoAuthStatus,
  listOpenCodeGoModels,
  logoutOpenCodeGo,
  pollOpenCodeGoDeviceAuth,
  selectOpenCodeGoOrg,
  startOpenCodeGoDeviceAuth
} from "../opencode-go-auth.js";

export interface AiCompletionRouterDeps {
  configRoot: string;
  workspaceRoot?: string;
}

function bindClientAbortSignal(req: Request, res: Response): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAborted = () => controller.abort();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  req.on("aborted", onAborted);
  res.on("close", onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      req.off("aborted", onAborted);
      res.off("close", onClose);
    }
  };
}

export function createAiCompletionRouter(deps: AiCompletionRouterDeps) {
  const router = Router();

  router.post("/api/ai/completion", async (req, res, next) => {
    const { signal, cleanup } = bindClientAbortSignal(req, res);
    try {
      const { prefix, suffix, language, singleLine } = req.body as {
        prefix?: unknown;
        suffix?: unknown;
        language?: unknown;
        singleLine?: unknown;
      };

      if (typeof prefix !== "string" || typeof suffix !== "string") {
        res.status(400).json({ error: "prefix and suffix are required." });
        return;
      }

      if (language !== "markdown" && language !== "latex") {
        res.status(400).json({ error: 'language must be "markdown" or "latex".' });
        return;
      }

      if (singleLine !== undefined && typeof singleLine !== "boolean") {
        res.status(400).json({ error: "singleLine must be a boolean when provided." });
        return;
      }

      const result = await completeAiInline(
        deps.configRoot,
        { prefix, suffix, language, ...(singleLine !== undefined ? { singleLine } : {}) },
        { workspaceRoot: deps.workspaceRoot, signal }
      );
      if (!signal.aborted && !res.headersSent) {
        res.json(result);
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      next(error);
    } finally {
      cleanup();
    }
  });

  router.post("/api/ai/completion/stream", async (req, res, next) => {
    const { signal, cleanup } = bindClientAbortSignal(req, res);
    try {
      const { prefix, suffix, language, singleLine } = req.body as {
        prefix?: unknown;
        suffix?: unknown;
        language?: unknown;
        singleLine?: unknown;
      };

      if (typeof prefix !== "string" || typeof suffix !== "string") {
        res.status(400).json({ error: "prefix and suffix are required." });
        return;
      }

      if (language !== "markdown" && language !== "latex") {
        res.status(400).json({ error: 'language must be "markdown" or "latex".' });
        return;
      }

      if (singleLine !== undefined && typeof singleLine !== "boolean") {
        res.status(400).json({ error: "singleLine must be a boolean when provided." });
        return;
      }

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const writeEvent = (payload: unknown) => {
        if (!signal.aborted && !res.writableEnded) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };

      const { completion } = await streamAiInlineCompletion(
        deps.configRoot,
        { prefix, suffix, language, ...(singleLine !== undefined ? { singleLine } : {}) },
        {
          workspaceRoot: deps.workspaceRoot,
          signal,
          onDelta: (text) => {
            writeEvent({ text });
          }
        }
      );

      writeEvent({ done: true, completion });
      if (!res.writableEnded) {
        res.end();
      }
    } catch (error) {
      if (signal.aborted) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      if (!res.headersSent) {
        next(error);
        return;
      }
      const message = error instanceof Error ? error.message : "AI stream failed.";
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: message, done: true, completion: "" })}\n\n`);
        res.end();
      }
    } finally {
      cleanup();
    }
  });

  router.post("/api/ai/proofread", async (req, res, next) => {
    const { signal, cleanup } = bindClientAbortSignal(req, res);
    try {
      const { paragraph, contextBefore, contextAfter } = req.body as {
        paragraph?: unknown;
        contextBefore?: unknown;
        contextAfter?: unknown;
      };

      if (typeof paragraph !== "string") {
        res.status(400).json({ error: "paragraph is required." });
        return;
      }

      if (contextBefore !== undefined && typeof contextBefore !== "string") {
        res.status(400).json({ error: "contextBefore must be a string when provided." });
        return;
      }

      if (contextAfter !== undefined && typeof contextAfter !== "string") {
        res.status(400).json({ error: "contextAfter must be a string when provided." });
        return;
      }

      const result = await proofreadAiParagraph(
        deps.configRoot,
        { paragraph, contextBefore, contextAfter },
        { workspaceRoot: deps.workspaceRoot, signal }
      );
      if (!signal.aborted && !res.headersSent) {
        res.json(result);
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      next(error);
    } finally {
      cleanup();
    }
  });

  router.post("/api/ai/test", async (req, res, next) => {
    try {
      const { raw } = (req.body ?? {}) as { raw?: unknown };
      if (raw !== undefined && typeof raw !== "string") {
        res.status(400).json({ error: "raw must be a string when provided." });
        return;
      }

      res.json(
        await testAiConnection(deps.configRoot, raw, {
          workspaceRoot: deps.workspaceRoot
        })
      );
    } catch (error) {
      next(error);
    }
  });

  // --- OpenCode Go Browser OAuth Device Authorization & Live Catalog ---

  router.get("/api/ai/opencode-go/auth/status", async (_req, res, next) => {
    try {
      res.json(await getOpenCodeGoAuthStatus(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/start", async (_req, res, next) => {
    try {
      res.json(await startOpenCodeGoDeviceAuth(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/poll", async (_req, res, next) => {
    try {
      res.json(await pollOpenCodeGoDeviceAuth(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/org", async (req, res, next) => {
    try {
      const { orgId } = (req.body ?? {}) as { orgId?: unknown };
      if (typeof orgId !== "string" || !orgId.trim()) {
        res.status(400).json({ error: "orgId is required." });
        return;
      }
      res.json(await selectOpenCodeGoOrg(deps.configRoot, orgId.trim()));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/opencode-go/auth/logout", async (_req, res, next) => {
    try {
      res.json(await logoutOpenCodeGo(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/ai/opencode-go/models", async (_req, res, next) => {
    try {
      res.json(await listOpenCodeGoModels(deps.configRoot));
    } catch (error) {
      next(error);
    }
  });

  // --- Antigravity ACP / CLI Headless Print Compatibility & Upgrade ---

  router.post("/api/ai/acp/status", async (req, res, next) => {
    try {
      const { acpCommand, acpArgs } = (req.body ?? {}) as {
        acpCommand?: unknown;
        acpArgs?: unknown;
      };
      if (acpCommand !== undefined && typeof acpCommand !== "string") {
        res.status(400).json({ error: "acpCommand must be a string when provided." });
        return;
      }
      if (
        acpArgs !== undefined &&
        (!Array.isArray(acpArgs) || !acpArgs.every((item) => typeof item === "string"))
      ) {
        res.status(400).json({ error: "acpArgs must be an array of strings when provided." });
        return;
      }
      res.json(
        await inspectAntigravityAcp(
          deps.configRoot,
          { acpCommand, acpArgs },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/acp/login", async (req, res, next) => {
    try {
      const { methodId, acpCommand, acpArgs } = (req.body ?? {}) as {
        methodId?: unknown;
        acpCommand?: unknown;
        acpArgs?: unknown;
      };
      if (methodId !== undefined && typeof methodId !== "string") {
        res.status(400).json({ error: "methodId must be a string when provided." });
        return;
      }
      if (acpCommand !== undefined && typeof acpCommand !== "string") {
        res.status(400).json({ error: "acpCommand must be a string when provided." });
        return;
      }
      if (
        acpArgs !== undefined &&
        (!Array.isArray(acpArgs) || !acpArgs.every((item) => typeof item === "string"))
      ) {
        res.status(400).json({ error: "acpArgs must be an array of strings when provided." });
        return;
      }
      res.json(
        await triggerAntigravityAcpLogin(
          deps.configRoot,
          { methodId, acpCommand, acpArgs },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/ai/acp/upgrade", async (req, res, next) => {
    try {
      const { acpCommand, acpArgs } = (req.body ?? {}) as {
        acpCommand?: unknown;
        acpArgs?: unknown;
      };
      if (acpCommand !== undefined && typeof acpCommand !== "string") {
        res.status(400).json({ error: "acpCommand must be a string when provided." });
        return;
      }
      if (
        acpArgs !== undefined &&
        (!Array.isArray(acpArgs) || !acpArgs.every((item) => typeof item === "string"))
      ) {
        res.status(400).json({ error: "acpArgs must be an array of strings when provided." });
        return;
      }
      res.json(
        await triggerAntigravityAcpUpgrade(
          deps.configRoot,
          { acpCommand, acpArgs },
          { workspaceRoot: deps.workspaceRoot }
        )
      );
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/ai/completion-config", async (_req, res, next) => {
    try {
      const { raw, value } = await loadAiCompletionConfig(deps.configRoot);
      const status = await resolveAiCompletionStatus(deps.configRoot);
      res.json({ raw, value, status });
    } catch (error) {
      next(error);
    }
  });

  router.put("/api/ai/completion-config", async (req, res, next) => {
    try {
      const { raw } = req.body as { raw?: unknown };

      if (typeof raw !== "string") {
        res.status(400).json({ error: "raw is required." });
        return;
      }

      const { raw: savedRaw, value } = await saveAiCompletionConfig(deps.configRoot, raw);
      const status = await resolveAiCompletionStatus(deps.configRoot);
      res.json({ raw: savedRaw, value, status });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
