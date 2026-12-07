#!/usr/bin/env python3
"""Vigila precios de Back Market y avisa por Telegram.

Lee products.json (lo editás desde la interfaz web o a mano), guarda el
historial en state.json y manda un mensaje cuando:
  * el precio está en o por debajo de tu precio objetivo, o
  * el precio bajó al menos `drop_percent` % respecto de la última vez.

Variables de entorno necesarias: TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID.
"""

from __future__ import annotations

import html
import json
import os
import random
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from curl_cffi import requests

ROOT = Path(__file__).resolve().parent
PRODUCTS_FILE = ROOT / "products.json"
STATE_FILE = ROOT / "state.json"
HISTORY_MAX = 500  # puntos de historial por producto (~3 semanas a 1/hora)

HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

LD_JSON_RE = re.compile(
    r'<script[^>]+type="application/ld\+json"[^>]*>(.*?)</script>', re.S | re.I
)
BLOCK_MARKERS = ("cf-chl", "Just a moment", "challenge-platform", "Access denied")


class Blocked(Exception):
    pass


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def load_json(path: Path, default):
    if not path.exists():
        return default
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def save_json(path: Path, data) -> None:
    with path.open("w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")


# ---------------------------------------------------------------- fetching


def fetch(url: str, session: requests.Session) -> str:
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            r = session.get(url, headers=HEADERS, timeout=30, impersonate="chrome")
            body = r.text
            if r.status_code in (403, 429, 503) or any(m in body[:5000] for m in BLOCK_MARKERS):
                raise Blocked(f"HTTP {r.status_code} (posible bloqueo anti-bots)")
            r.raise_for_status()
            return body
        except Exception as e:  # noqa: BLE001
            last_err = e
            time.sleep(5 * (attempt + 1) + random.random() * 3)
    assert last_err is not None
    raise last_err


def _walk(obj):
    if isinstance(obj, dict):
        yield obj
        for v in obj.values():
            yield from _walk(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from _walk(v)


def _to_float(value) -> float | None:
    if value is None:
        return None
    try:
        return float(str(value).replace(",", ""))
    except ValueError:
        return None


def parse_product(page: str) -> dict:
    """Devuelve {'name', 'price', 'currency', 'in_stock'} desde el JSON-LD."""
    for raw in LD_JSON_RE.findall(page):
        try:
            data = json.loads(html.unescape(raw.strip()))
        except json.JSONDecodeError:
            continue
        for node in _walk(data):
            types = node.get("@type")
            types = types if isinstance(types, list) else [types]
            if "Product" not in types or "offers" not in node:
                continue
            offers = node["offers"]
            offers = offers if isinstance(offers, list) else [offers]
            prices, currency, in_stock = [], None, False
            for off in offers:
                if not isinstance(off, dict):
                    continue
                p = _to_float(off.get("price")) or _to_float(off.get("lowPrice"))
                if p is not None:
                    prices.append(p)
                currency = currency or off.get("priceCurrency")
                avail = str(off.get("availability", ""))
                if not avail or "InStock" in avail or "LimitedAvailability" in avail:
                    in_stock = True
            if prices:
                return {
                    "name": node.get("name"),
                    "price": min(prices),
                    "currency": currency or "USD",
                    "in_stock": in_stock,
                }
    # Plan B: buscar un "price" suelto en el HTML.
    m = re.search(r'"price"\s*:\s*"?(\d+(?:\.\d+)?)', page)
    if m:
        return {"name": None, "price": float(m.group(1)), "currency": "USD", "in_stock": True}
    raise ValueError("No encontré el precio en la página")


# ---------------------------------------------------------------- búsquedas

STOPWORDS = {"de", "del", "con", "y", "a", "el", "la", "en", "the", "with", "and", "of", "gb", "tb"}
SEARCH_URL = "https://www.backmarket.com/en-us/search?q={q}"
BASE_URL = "https://www.backmarket.com"
CARD_RE = re.compile(
    r'<a\b[^>]*?href="((?:https://www\.backmarket\.com)?/[a-z]{2}-[a-z]{2}/p/[^"?#]+)[^"]*"[^>]*>(.*?)</a>',
    re.S | re.I,
)
TAG_RE = re.compile(r"<[^>]+>")
PRICE_RE = re.compile(r"(?<![Ss]ave\s)\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+(?:\.\d{2})?)")


def normalize(text: str) -> str:
    """Pasa a minúsculas y unifica unidades: '16 GB'→'16gb', '16"'/'16-inch'→'16in'."""
    t = html.unescape(text or "").lower().replace("-", " ").replace("_", " ")
    t = t.replace("”", '"').replace("''", '"')
    t = re.sub(r"(\d+)\s*(?:\"|inches|inch|in\b|pulgadas|pulg)", r"\1in", t)
    t = re.sub(r"(\d+)\s*(?:gb\s*)?(?:de\s+)?ram\b", r"\1gb ram", t)
    t = re.sub(r"(\d+)\s*(gb|tb)\b", r"\1\2", t)
    t = re.sub(r"[^a-z0-9.]+", " ", t)
    t = re.sub(r"\b(m[1-9])\s+(pro|max|ultra)\b", r"\1\2", t)  # 'm1 pro' ≠ 'm1'
    t = re.sub(r"\b(m[1-9])\s+chip\b", r"\1", t)
    return f" {t.strip()} "


def matches(title: str, include: list[str], exclude: list[str]) -> bool:
    n = normalize(title)
    has = lambda w: (" " + normalize(w).strip() + " ") in n  # noqa: E731
    return all(has(w) for w in include if w.strip()) and not any(
        has(w) for w in exclude if w.strip()
    )


def _cards_from_html(page: str) -> list[dict]:
    """Saca tarjetas de producto (link, título, precio) del HTML de la búsqueda."""
    out: dict[str, dict] = {}
    for href, inner in CARD_RE.findall(page):
        text = re.sub(r"\s+", " ", html.unescape(TAG_RE.sub(" ", inner))).strip()
        m = PRICE_RE.search(text)
        if not m:
            continue
        price = float(m.group(1).replace(",", ""))
        title = re.split(r"\b(?:Starting at|From)\b|\$", text)[0].strip(" -·|")
        url = href if href.startswith("http") else BASE_URL + href
        slug = url.rstrip("/").split("/p/")[-1].split("/")[0].replace("-", " ")
        prev = out.get(url)
        if prev is None or price < prev["price"]:
            out[url] = {"url": url, "title": title or slug, "match_text": f"{title} {slug}", "price": price}
    return list(out.values())


def _cards_from_ldjson(page: str) -> list[dict]:
    out = []
    for raw in LD_JSON_RE.findall(page):
        try:
            data = json.loads(html.unescape(raw.strip()))
        except json.JSONDecodeError:
            continue
        for node in _walk(data):
            t = node.get("@type")
            if t != "Product" and not (isinstance(t, list) and "Product" in t):
                continue
            offers = node.get("offers") or {}
            offers = offers[0] if isinstance(offers, list) and offers else offers
            price = _to_float(offers.get("price")) or _to_float(offers.get("lowPrice")) if isinstance(offers, dict) else None
            url = node.get("url") or (offers.get("url") if isinstance(offers, dict) else None)
            if price and url and "/p/" in url:
                url = url if url.startswith("http") else BASE_URL + url
                name = node.get("name") or ""
                out.append({"url": url, "title": name, "match_text": name + " " + url, "price": price})
    return out


def search(query: str, session: requests.Session) -> list[dict]:
    from urllib.parse import quote_plus

    page = fetch(SEARCH_URL.format(q=quote_plus(query)), session)
    cards = _cards_from_ldjson(page) or _cards_from_html(page)
    if not cards:
        raise ValueError("La búsqueda no devolvió productos legibles (puede que la página haya cambiado)")
    return cards


# ---------------------------------------------------------------- telegram


def send_telegram(text: str) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        print("[telegram] Falta TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID; mensaje no enviado:\n" + text)
        return
    r = requests.post(
        f"https://api.telegram.org/bot{token}/sendMessage",
        json={
            "chat_id": chat_id,
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": False,
        },
        timeout=30,
    )
    if r.status_code != 200:
        print(f"[telegram] Error {r.status_code}: {r.text}", file=sys.stderr)


def money(value: float, currency: str) -> str:
    symbol = {"USD": "$", "EUR": "€", "GBP": "£"}.get(currency, currency + " ")
    return f"{symbol}{value:,.2f}"


# ---------------------------------------------------------------- main


def main() -> int:
    config = load_json(PRODUCTS_FILE, {"settings": {}, "products": []})
    settings = config.get("settings", {})
    drop_percent = float(settings.get("drop_percent", 5))
    products = [p for p in config.get("products", []) if p.get("enabled", True)]

    state = load_json(STATE_FILE, {})
    meta = state.setdefault("_meta", {})
    session = requests.Session()

    checked = blocked = 0
    for i, prod in enumerate(products):
        pid, url = prod["id"], prod["url"]
        entry = state.setdefault(pid, {"history": []})
        if i:
            time.sleep(3 + random.random() * 4)  # no martillar el sitio
        try:
            info = parse_product(fetch(url, session))
        except Blocked as e:
            blocked += 1
            entry["last_error"] = str(e)
            print(f"[{pid}] BLOQUEADO: {e}")
            continue
        except Exception as e:  # noqa: BLE001
            entry["last_error"] = str(e)
            print(f"[{pid}] ERROR: {e}")
            continue

        checked += 1
        price, cur = info["price"], info["currency"]
        name = prod.get("name") or info["name"] or url
        prev = entry.get("last_price")
        lowest = entry.get("lowest_price")
        target = _to_float(prod.get("target_price"))

        entry.update(
            name=info["name"] or entry.get("name"),
            last_price=price,
            currency=cur,
            in_stock=info["in_stock"],
            lowest_price=price if lowest is None else min(lowest, price),
            last_checked=now_iso(),
            last_error=None,
        )
        entry["history"] = (entry["history"] + [[now_iso(), price]])[-HISTORY_MAX:]
        print(f"[{pid}] {name}: {money(price, cur)} (antes: {prev}, objetivo: {target})")

        if not info["in_stock"]:
            continue

        reasons = []
        # 1) Precio objetivo. Avisa una vez por cada precio nuevo que lo cumpla.
        if target is not None and price <= target and entry.get("last_alert_price") != price:
            reasons.append(f"🎯 Está por debajo de tu objetivo ({money(target, cur)})")
        # 2) Bajó X % desde la última lectura.
        if prod.get("alert_on_drop", True) and prev and price <= prev * (1 - drop_percent / 100):
            pct = (prev - price) / prev * 100
            reasons.append(f"📉 Bajó {pct:.0f}% (antes {money(prev, cur)})")

        if reasons:
            msg = (
                f"<b>{html.escape(name)}</b>\n"
                f"💰 Precio actual: <b>{money(price, cur)}</b>\n"
                + "\n".join(reasons)
                + f"\n🏷️ Mínimo visto: {money(entry['lowest_price'], cur)}"
                + f"\n<a href=\"{html.escape(url)}\">Ver en Back Market</a>"
            )
            send_telegram(msg)
            entry["last_alert_price"] = price
        elif target is not None and price > target:
            entry["last_alert_price"] = None  # volvió a subir: el próximo cruce avisa de nuevo

    # ---- Búsquedas por título con precio máximo
    searches = [s for s in config.get("searches", []) if s.get("enabled", True)]
    for srch in searches:
        sid, query = srch["id"], srch["query"]
        entry = state.setdefault(sid, {"history": []})
        max_price = _to_float(srch.get("max_price"))
        include = srch.get("include") or [w for w in normalize(query).split() if w not in STOPWORDS]
        exclude = srch.get("exclude") or []
        time.sleep(3 + random.random() * 4)
        try:
            cards = search(query, session)
        except Blocked as e:
            blocked += 1
            entry["last_error"] = str(e)
            print(f"[{sid}] BLOQUEADO: {e}")
            continue
        except Exception as e:  # noqa: BLE001
            entry["last_error"] = str(e)
            print(f"[{sid}] ERROR: {e}")
            continue

        checked += 1
        found = sorted((c for c in cards if matches(c["match_text"], include, exclude)), key=lambda c: c["price"])
        best = found[0] if found else None
        entry.update(
            name=query,
            last_checked=now_iso(),
            last_error=None,
            currency="USD",
            results=len(cards),
            matches=[{k: c[k] for k in ("title", "url", "price")} for c in found[:10]],
            last_price=best["price"] if best else None,
            best_url=best["url"] if best else None,
        )
        if best:
            low = entry.get("lowest_price")
            entry["lowest_price"] = best["price"] if low is None else min(low, best["price"])
            entry["history"] = (entry["history"] + [[now_iso(), best["price"]]])[-HISTORY_MAX:]
        print(f"[{sid}] '{query}': {len(cards)} resultados, {len(found)} coinciden"
              + (f", más barato {money(best['price'], 'USD')}" if best else ""))

        # Avisa por cada publicación bajo el tope que no haya avisado ya a ese precio o menos.
        alerted = entry.setdefault("alerted", {})
        new_hits = [c for c in found if max_price is not None and c["price"] <= max_price
                    and (c["url"] not in alerted or c["price"] < alerted[c["url"]])]
        # Si una publicación volvió a subir por encima del tope, se olvida para avisar de nuevo.
        for c in found:
            if max_price is not None and c["price"] > max_price:
                alerted.pop(c["url"], None)
        if new_hits:
            lines = [
                f"• <a href=\"{html.escape(c['url'])}\">{html.escape(c['title'][:90])}</a>: <b>{money(c['price'], 'USD')}</b>"
                for c in new_hits[:8]
            ]
            more = f"\n…y {len(new_hits) - 8} más" if len(new_hits) > 8 else ""
            send_telegram(
                f"🔎 <b>{html.escape(query)}</b>\n🎯 Por debajo de {money(max_price, 'USD')}:\n"
                + "\n".join(lines) + more
            )
            for c in new_hits:
                alerted[c["url"]] = c["price"]

    # Aviso si Back Market nos bloquea en todas las consultas (una sola vez).
    total = len(products) + len(searches)
    if total and checked == 0 and blocked:
        meta["blocked_runs"] = meta.get("blocked_runs", 0) + 1
        if meta["blocked_runs"] == 3:
            send_telegram(
                "⚠️ Back Market está bloqueando al vigilante desde hace 3 ejecuciones. "
                "Revisá la pestaña Actions del repo."
            )
    else:
        meta["blocked_runs"] = 0

    # Limpia del estado los productos que borraste.
    valid = {p["id"] for p in config.get("products", []) + config.get("searches", [])}
    for key in [k for k in state if k != "_meta" and k not in valid]:
        del state[key]

    meta["last_run"] = now_iso()
    meta["last_run_checked"] = checked
    meta["last_run_total"] = total
    save_json(STATE_FILE, state)
    print(f"Listo: {checked}/{total} productos y búsquedas leídos.")
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--test-telegram":
        send_telegram("✅ ¡El bot de alertas de Back Market funciona!")
        sys.exit(0)
    sys.exit(main())
