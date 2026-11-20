import asyncio
import json
import os
import random
import urllib.request
from playwright.async_api import async_playwright

PROMPT = os.environ.get("MUSE_PROMPT", "")
COOKIES_RAW = os.environ.get("MUSE_COOKIES", "[]")
WORKER_NAME = os.environ.get("WORKER_NAME", "Muse AI")
JOB_ID = os.environ.get("JOB_ID", "")
CALLBACK_URL = os.environ.get("CALLBACK_URL", "")
CALLBACK_SECRET = os.environ.get("CALLBACK_SECRET", "")


def send_to_web(reply: str = "", error: str = ""):
    if not CALLBACK_URL or not JOB_ID:
        return
    payload = json.dumps({
        "secret": CALLBACK_SECRET,
        "action": "MUSE_CALLBACK",
        "jobId": JOB_ID,
        "workerName": WORKER_NAME,
        "reply": reply,
        "error": error,
    }).encode("utf-8")
    req = urllib.request.Request(
        CALLBACK_URL,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        urllib.request.urlopen(req, timeout=20)
    except Exception:
        pass


def normalize_cookies(raw_list):
    cleaned = []
    ss_map = {"no_restriction": "None", "none": "None", "lax": "Lax", "strict": "Strict"}
    for c in raw_list:
        if not c.get("name") or not c.get("domain"):
            continue
        item = {
            "name": str(c["name"]),
            "value": str(c.get("value", "")),
            "domain": str(c["domain"]),
            "path": str(c.get("path", "/")),
            "secure": bool(c.get("secure", True)),
            "httpOnly": bool(c.get("httpOnly", False)),
        }
        ss = str(c.get("sameSite", "")).lower()
        if ss in ss_map:
            item["sameSite"] = ss_map[ss]
        cleaned.append(item)
    return cleaned


async def main():
    cookies = normalize_cookies(json.loads(COOKIES_RAW or "[]"))
    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-blink-features=AutomationControlled"],
        )
        context = await browser.new_context(
            viewport={"width": 1366, "height": 768},
            locale="vi-VN",
            timezone_id="Asia/Ho_Chi_Minh",
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        )
        await context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})")

        if cookies:
            await context.add_cookies(cookies)

        page = await context.new_page()
        try:
            await page.goto("https://muse.ai", wait_until="domcontentloaded", timeout=45000)
            await asyncio.sleep(random.uniform(2.0, 4.0))

            box = page.locator("textarea, [contenteditable='true'], input[type='text']").first
            await box.wait_for(timeout=25000)
            await box.click()
            await asyncio.sleep(random.uniform(0.5, 1.2))

            await box.press_sequentially(PROMPT, delay=random.randint(25, 65))
            await asyncio.sleep(random.uniform(0.6, 1.5))
            await page.keyboard.press("Enter")

            # Đợi Muse.ai trả lời xong hoàn toàn (kiểm tra đến khi chữ ngừng chạy thêm)
            await asyncio.sleep(8.0)
            prev_len = 0
            stable_ticks = 0
            reply = ""
            for _ in range(20):
                reply = await page.evaluate(
                    """() => {
                        const selectors = ['[data-message-author-role="assistant"]', '[class*="assistant"]', '[class*="message"]', '.markdown', 'article'];
                        for (const sel of selectors) {
                            const nodes = Array.from(document.querySelectorAll(sel)).filter(el => el.innerText && el.innerText.trim().length > 0);
                            if (nodes.length > 0) return nodes[nodes.length - 1].innerText.trim();
                        }
                        return document.body.innerText.trim().slice(-12000);
                    }"""
                )
                if len(reply) > 0 and len(reply) == prev_len:
                    stable_ticks += 1
                    if stable_ticks >= 2:
                        break
                else:
                    stable_ticks = 0
                    prev_len = len(reply)
                await asyncio.sleep(1.5)

            send_to_web(reply=reply)
        except Exception as e:
            send_to_web(error=str(e))
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
