"""Provedor de IA compartilhado, compativel com a API da OpenAI.

A chave fica na config do modulo (campo `secret`, gravado em ~/.easywork/state.json
com permissao 0600) ou na variavel de ambiente EASYWORK_AI_KEY, que tem precedencia.
Nada de chave em log ou resposta HTTP.
"""

from __future__ import annotations

import json
import os
import socket
import urllib.error
import urllib.request
from typing import Any

from easywork import registry
from easywork.app import Route

PRESETS = {
    "openai": "https://api.openai.com/v1",
    "deepseek": "https://api.deepseek.com/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "groq": "https://api.groq.com/openai/v1",
}
MAX_BODY = 8 * 1024 * 1024


class AIProviderError(Exception):
    pass


class AIProvider:
    def __init__(self, ctx):
        self.ctx = ctx

    # -- estado -------------------------------------------------------
    def _config(self) -> dict[str, Any]:
        try:
            return self.ctx.config() or {}
        except Exception:  # noqa: BLE001 - config quebrada nao derruba o servico
            return {}

    @property
    def provider(self) -> str:
        return str(self._config().get("provider") or "openai").strip().lower()

    @property
    def model(self) -> str:
        return str(self._config().get("model") or "").strip()

    def key_from_env(self) -> bool:
        return bool(os.environ.get("EASYWORK_AI_KEY", "").strip())

    def key(self) -> str:
        env = os.environ.get("EASYWORK_AI_KEY", "").strip()
        if env:
            return env
        return str(self._config().get("api_key") or "").strip()

    def base_url(self) -> str:
        raw = str(self._config().get("base_url") or "").strip().rstrip("/")
        return raw or PRESETS.get(self.provider, "")

    def configured(self) -> bool:
        return bool(self.model and self.key() and self.base_url())

    def label(self) -> str:
        if not self.model:
            return "nao configurado"
        return f"{self.provider}/{self.model}"

    def state(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "base_url": self.base_url(),
            "model": self.model,
            "configured": self.configured(),
            "has_key": bool(self.key()),
            "key_from_env": self.key_from_env(),
            "label": self.label(),
        }

    # -- chamada ------------------------------------------------------
    def chat(self, messages: list[dict], timeout: int = 600) -> tuple[str, float | None]:
        if not self.configured():
            raise AIProviderError("Provedor de IA nao configurado (modelo, chave e URL base).")
        url = self.base_url() + "/chat/completions"
        body = json.dumps({
            "model": self.model, "messages": messages,
            "temperature": 0.2, "stream": False,
        }).encode("utf-8")
        req = urllib.request.Request(url, data=body, method="POST", headers={
            "Authorization": f"Bearer {self.key()}",
            "Content-Type": "application/json",
        })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read(MAX_BODY + 1)
        except urllib.error.HTTPError as e:
            if e.code == 401:
                msg = "Chave de API invalida (HTTP 401). Confira a chave do provedor."
            elif e.code == 429:
                msg = "Limite de uso do provedor atingido (HTTP 429). Tente mais tarde."
            elif e.code >= 500:
                msg = f"O provedor de IA falhou (HTTP {e.code})."
            else:
                msg = f"O provedor recusou a requisicao (HTTP {e.code})."
            raise AIProviderError(msg) from None
        except (TimeoutError, socket.timeout):
            raise AIProviderError("Tempo esgotado ao falar com o provedor de IA.") from None
        except urllib.error.URLError as e:
            reason = str(e.reason or "")
            if "timed out" in reason.lower():
                raise AIProviderError("Tempo esgotado ao falar com o provedor de IA.") from None
            raise AIProviderError(f"Nao foi possivel falar com o provedor de IA: {reason[:200]}") from None
        if len(raw) > MAX_BODY:
            raise AIProviderError("Resposta do provedor de IA grande demais.")
        try:
            data = json.loads(raw.decode("utf-8", errors="replace"))
            content = data["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError):
            raise AIProviderError("Resposta do provedor de IA em formato inesperado.") from None
        if isinstance(content, list):  # alguns provedores devolvem partes
            content = "".join(str(p.get("text", "")) for p in content if isinstance(p, dict))
        if not isinstance(content, str) or not content.strip():
            raise AIProviderError("O provedor de IA nao retornou texto.")
        # MVP: sem tabela de precos, nao estimamos custo (a UI mostra "—").
        return content, None


def register(ctx):
    ai = AIProvider(ctx)
    services = getattr(ctx, "services", None)
    if services is not None:
        services["ai"] = ai

    def state(req):
        return ai.state()

    def put(req):
        body = req.json or {}
        values: dict[str, Any] = {}
        for key in ("provider", "base_url", "model", "api_key"):
            if key in body:
                values[key] = body[key]
        m = getattr(ctx, "module", None)
        if m is None:
            raise ctx.ApiError(500, "internal", "Modulo indisponivel para salvar a configuracao.")
        try:
            registry.set_config(m, values)
        except registry.RegistryError as e:
            raise ctx.ApiError(400, "config", str(e)) from None
        return ai.state()

    def test(req):
        if not ai.configured():
            raise ctx.ApiError(412, "not_configured",
                               "Configure provedor, modelo e chave em Extensoes > Provedores de IA.")
        try:
            content, _cost = ai.chat([{"role": "user", "content": "responda ok"}], timeout=30)
        except AIProviderError as e:
            raise ctx.ApiError(502, "provider_error", str(e)) from None
        return {"ok": True, "reply": content[:200], "provider": ai.provider, "model": ai.model}

    return [
        Route("GET", "/provider", state, "service"),
        Route("PUT", "/provider", put, "service"),
        Route("POST", "/test", test, "service"),
    ]
