#!/usr/bin/env python3
import argparse
import json
from pathlib import Path
from playwright.sync_api import sync_playwright


def main() -> None:
    parser = argparse.ArgumentParser(description="Drive music-pilot v2 vault-browse-and-rebind journey")
    parser.add_argument("--url", required=True, help="Base URL of running verify-music-pilot instance")
    parser.add_argument("--evidence-dir", required=True, help="Directory to write screenshots and JSON report")
    args = parser.parse_args()

    out_dir = Path(args.evidence_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    http_log = []
    console_errors = []

    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(viewport={"width": 1280, "height": 800})
        page = context.new_page()

        def on_response(response):
            url = response.url
            if "/v1/" in url or url.endswith("/health"):
                http_log.append(
                    {
                        "method": response.request.method,
                        "path": url.replace(args.url, ""),
                        "status": response.status,
                    }
                )

        def on_console(msg):
            if msg.type == "error":
                console_errors.append(msg.text)

        page.on("response", on_response)
        page.on("console", on_console)

        # 1. 打开桌面端首页并等待演示曲目加载
        page.goto(args.url, wait_until="networkidle")
        page.get_by_role("heading", name="音乐库").wait_for(state="visible", timeout=10000)
        page.get_by_role("button", name="晴天").first.wait_for(state="visible", timeout=10000)
        page.screenshot(path=str(out_dir / "01-vault-desktop.png"), full_page=True)
        (out_dir / "01-vault-aria.txt").write_text(
            page.locator("main").inner_text(), encoding="utf-8"
        )

        # 2. 搜索并验证过滤效果
        search_box = page.get_by_label("搜索音乐库")
        search_box.fill("夜曲")
        page.wait_for_timeout(450)
        assert page.locator(".song-row").filter(has_text="夜曲").count() >= 1, "搜索夜曲应命中结果"
        assert page.locator(".song-row").filter(has_text="晴天").count() == 0, "搜索夜曲后不应显示晴天"
        page.get_by_role("button", name="清空").click()
        page.wait_for_timeout(400)

        # 3. 切换「需留意」筛选胶囊
        attention_btn = page.locator("button.seg-pill").filter(has_text="需留意")
        attention_btn.wait_for(state="visible", timeout=5000)
        attention_btn.click()
        page.wait_for_timeout(350)
        assert page.locator(".song-row").filter(has_text="夜曲").count() >= 1
        assert page.locator(".song-row").filter(has_text="七里香").count() >= 1
        page.screenshot(path=str(out_dir / "02-attention-filter.png"), full_page=True)

        # 4. 打开失败曲目详情 Sheet 并触发候选检索
        page.locator(".song-row").filter(has_text="夜曲").first.click()
        dialog = page.get_by_role("dialog", name="歌曲详情")
        dialog.wait_for(state="visible", timeout=5000)
        page.screenshot(path=str(out_dir / "03-track-sheet.png"), full_page=True)

        dialog.get_by_role("button", name="不对？挑一首替代").click()
        cand_row = dialog.locator(".cand-row").first
        cand_row.wait_for(state="visible", timeout=5000)
        page.screenshot(path=str(out_dir / "04-rebind-candidates.png"), full_page=True)

        # 5. 一键替代为 Apple Music 候选「夜曲」
        target_cand = dialog.locator(".cand-row").filter(has_text="夜曲").first
        target_cand.get_by_role("button", name="选这首").click()
        page.get_by_text("已替换为").wait_for(state="visible", timeout=5000)
        page.wait_for_timeout(400)
        dialog.get_by_text("已同步").first.wait_for(state="visible", timeout=5000)
        page.screenshot(path=str(out_dir / "05-after-rebind.png"), full_page=True)

        # 6. 关闭 Sheet 并验证移动端 390x844 视口无横向溢出
        dialog.get_by_role("button", name="关闭").click()
        page.set_viewport_size({"width": 390, "height": 844})
        page.goto(args.url, wait_until="networkidle")
        page.get_by_label("移动端主导航").wait_for(state="visible", timeout=5000)
        overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
        page.screenshot(path=str(out_dir / "06-mobile-vault.png"), full_page=True)

        browser.close()

    rebind_calls = [r for r in http_log if r["method"] == "POST" and "/rebind" in r["path"]]
    search_calls = [r for r in http_log if r["method"] == "GET" and "/targets/apple-music/search" in r["path"]]
    assert rebind_calls and rebind_calls[-1]["status"] == 200, f"rebind failed: {rebind_calls}"
    assert search_calls and search_calls[-1]["status"] == 200, f"search failed: {search_calls}"
    assert not overflow, "mobile viewport has horizontal overflow"

    report = {
        "ok": True,
        "url": args.url,
        "rebindCalls": rebind_calls,
        "searchCalls": search_calls,
        "httpCount": len(http_log),
        "consoleErrors": console_errors,
        "mobileOverflow": overflow,
    }
    (out_dir / "drive-report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
