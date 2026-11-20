import asyncio
import json
import os
import random
import urllib.request
from playwright.async_api import async_playwright

PROMPT = os.environ.get("MUSE_PROMPT", "")
COOKIES_RAW = os.environ.get("MUSE_COOKIES", "[]")
TG_TOKEN = os.environ.get("TG_TOKEN", "")
TG_CHAT_ID = os.environ.get("TG_CHAT_ID", "")
WORKER_NAME = os.environ.get("WORKER_NAME", "Muse AI")

# Tùy chọn: Điền Proxy IP Việt Nam nếu có (VD: "http://user:pass@ip:port"), để trống nếu dùng mặc định
VN_PROXY = os.environ.get("VN_PROXY", "").strip()


def send_telegram(text: str):
    if not TG_TOKEN or not TG_CHAT_ID:
        return
    url = f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage"
    data = json.dumps({"chat_id": TG_CHAT_ID, "text": text}).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=15)


def normalize_cookies(raw_list):
    cleaned = []
    ss_map = {"no_restriction": "None", "none": "None", "lax": "Lax", "strict": "Strict"}
    for c in raw_list:
        if not c.get("name") or not c.get("domain"):
            continue
        item = {
            "name": str(c["name"]),
            "value": str(c["value", ""]),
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
    launch_opts = {
        "headless": True,
        "args": ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
    }
    if VN_PROXY:
        launch_opts["proxy"] = {"server": VN_PROXY}

    async with async_playwright() as p:
        browser = await p.chromium.launch(**launch_opts)
        context = await browser.new_context(
            viewport={"width": 1366, "height": 768},
            locale="vi-VN",
            timezone_id="Asia/Ho_Chi_Minh",
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        )
        # Ẩn dấu vết trình duyệt tự động (webdriver)
        await context.add_init_script("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})")

        if cookies:
            await context.add_cookies(cookies)

        page = await context.new_page()
        try:
            await page.goto("https://muse.ai", wait_until="domcontentloaded", timeout=45000)
            await asyncio.sleep(random.uniform(2.0, 4.0))  # Chờ tự nhiên như người đọc trang

            box = page.locator("textarea, [contenteditable='true'], input[type='text']").first
            await box.wait_for(timeout=25000)
            await box.click()
            await asyncio.sleep(random.uniform(0.5, 1.2))

            # Gõ từng chữ với tốc độ ngẫu nhiên thay vì dán cái rụp
            await box.press_sequentially(PROMPT, delay=random.randint(25, 65))
            await asyncio.sleep(random.uniform(0.6, 1.5))
            await page.keyboard.press("Enter")

            # Chờ AI trả lời (14 - 18 giây ngẫu nhiên)
            await asyncio.sleep(random.uniform(14.0, 18.0))

            reply = await page.evaluate(
                """() => {
                    const selectors = ['[class*="message"]', '[class*="response"]', '[class*="assistant"]', '.markdown', 'article', 'p'];
                    for (const sel of selectors) {
                        const nodes = Array.from(document.querySelectorAll(sel)).filter(el => el.innerText && el.innerText.trim().length > 0);
                        if (nodes.length > 0) return nodes[nodes.length - 1].innerText.trim();
                    }
                    return document.body.innerText.trim().slice(-2000);
                }"""
            )
            send_telegram(f"✅ {WORKER_NAME} trả lời:\n\n{reply}\n\n(Reply tin nhắn này kèm /giao gas1 để đẩy việc)")
        except Exception as e:
            send_telegram(f"❌ {WORKER_NAME} gặp lỗi: {str(e)}")
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
