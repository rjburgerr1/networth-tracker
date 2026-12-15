from app.providers.base import Provider
from app.providers.simplefin import SimpleFINProvider

PROVIDERS: dict[str, Provider] = {"simplefin": SimpleFINProvider()}


def get_provider(name: str) -> Provider:
    return PROVIDERS[name]
