"""Explicit, portable configuration for OpenAI-compatible clip analysis."""
from dataclasses import dataclass, field
import os
from urllib.parse import urlsplit


@dataclass(frozen=True)
class AnalysisConfig:
    api_key: str = field(repr=False)
    base_url: str
    model: str


def analysis_config() -> AnalysisConfig | None:
    def value(name):
        return os.environ.get(name, '').strip()

    key, base, model = value('LLM_API_KEY'), value('LLM_BASE_URL'), value('LLM_MODEL')
    if key or base:
        if not key:
            raise RuntimeError('LLM_BASE_URL requires LLM_API_KEY')
        base = base or 'https://api.openai.com/v1'
    elif value('OPENAI_API_KEY'):
        key, base = value('OPENAI_API_KEY'), 'https://api.openai.com/v1'
    elif value('AGENTROUTER_API_KEY'):
        # Legacy opt-in only. No impersonated client headers or key fallback.
        key = value('AGENTROUTER_API_KEY')
        base = value('AGENTROUTER_BASE_URL') or 'https://agentrouter.org/v1'
    else:
        if model:
            raise RuntimeError('LLM_MODEL requires an analysis API key')
        return None

    parsed = urlsplit(base)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password \
            or parsed.query or parsed.fragment:
        raise RuntimeError('LLM_BASE_URL must be an HTTPS API base URL without credentials or query parameters')
    if not model:
        if parsed.hostname != 'api.openai.com':
            raise RuntimeError('Set LLM_MODEL to a model supported by your analysis provider')
        model = 'gpt-4o-mini'
    return AnalysisConfig(key, base.rstrip('/'), model)


def make_analysis_client():
    config = analysis_config()
    if config is None:
        raise RuntimeError('Configure LLM_API_KEY or OPENAI_API_KEY to enable AI analysis')
    from openai import OpenAI
    return OpenAI(api_key=config.api_key, base_url=config.base_url, timeout=90.0, max_retries=1)
