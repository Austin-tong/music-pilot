#!/usr/bin/env python3
"""music-pilot v2 确定性浏览器 E2E 驱动（Playwright Chromium）。

由 `run-e2e.mjs` 编排调用，每个 phase 对应一个独立浏览器进程：

- `main`    场景 1（双端三页布局与触控健康）、场景 2（筛选 / 详情抽屉换绑 / 最近红心横条复位）、
            场景 3（AI 开关持久化 + 同步触发与幂等）
- `auth`    场景 4（管理员口令鉴权闭环，独立 --with-auth 实例）
- `persist` 场景 5 前半（真实 OS 进程重启后曲目与设置完整保留）
- `v21`     场景 6（五平台连接卡片 + 按平台历史导入配置持久化 + 断开保曲库）
- `antiban` 场景 7（多目标 429 冷却跨路由隔离 + Apple 搜歌零个人头 + 单曲 400 不阻塞 + 零恐吓文案）
- `scan`    场景 5 后半（全部实例的服务端日志与 SQLite 明文列敏感串扫描）

所有断言只走真实用户路径（浏览器点选 / 公开 HTTP 路由）与只读 SQLite 核对，
绝不调用内部 setter 或绕过 Seam。
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
import traceback
from pathlib import Path

from playwright.sync_api import sync_playwright

DESKTOP = {"width": 1280, "height": 800}
MOBILE = {"width": 390, "height": 844}
DEFAULT_TIMEOUT_MS = 15_000

# 预置演示曲目（与 verify-server.mjs 的 seedDemoData 保持一致；实际 id 以启动元数据为准）
FALLBACK_SEED_IDS = {
    "晴天": "11111111-1111-4111-8111-111111111101",
    "稻香": "11111111-1111-4111-8111-111111111102",
    "夜曲": "11111111-1111-4111-8111-111111111103",
    "七里香": "11111111-1111-4111-8111-111111111104",
}


def require(condition: object, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def open_db(db_path: str) -> sqlite3.Connection:
    con = sqlite3.connect(db_path, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def query(con: sqlite3.Connection, sql: str, *params: object) -> list[dict]:
    return [dict(row) for row in con.execute(sql, params).fetchall()]


class Recorder:
    """收集 pageerror / console error / 非预期 HTTP 失败响应。"""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url
        self.page_errors: list[str] = []
        self.console_errors: list[str] = []
        self.bad_responses: list[dict] = []

    def attach(self, page) -> None:
        page.on("pageerror", lambda err: self.page_errors.append(str(err)))
        page.on("console", self._on_console)
        page.on("response", self._on_response)

    def _on_console(self, msg) -> None:
        if msg.type == "error":
            self.console_errors.append(msg.text)

    def _on_response(self, response) -> None:
        if response.status >= 400:
            self.bad_responses.append(
                {
                    "method": response.request.method,
                    "url": response.url,
                    "status": response.status,
                }
            )

    def unexpected(self, allow) -> list[dict]:
        return [item for item in self.bad_responses if not allow(item)]


class Runner:
    def __init__(self, phase: str, evidence_dir: str) -> None:
        self.phase = phase
        self.evidence_dir = Path(evidence_dir)
        self.evidence_dir.mkdir(parents=True, exist_ok=True)
        self.steps: list[dict] = []
        self.screenshots: list[str] = []
        self.failed = False

    def shot(self, page, name: str) -> str:
        path = self.evidence_dir / f"{name}.png"
        # 安全守卫：拒绝跟随符号链接或越界写入 evidence_dir 之外的任意位置。
        if path.is_symlink() or os.path.islink(str(path)):
            raise AssertionError(f"拒绝写入截图符号链接: {path}")
        evidence_real = os.path.realpath(str(self.evidence_dir))
        target_real = os.path.realpath(str(path))
        if os.path.commonpath([evidence_real, target_real]) != evidence_real or target_real == evidence_real:
            raise AssertionError(
                f"拒绝越界写入截图路径: target={target_real}, evidence_dir={evidence_real}"
            )
        page.screenshot(path=str(path), full_page=True)
        self.screenshots.append(str(path))
        return str(path)

    def step(self, name: str, fn, step_id: str | None = None) -> None:
        started = time.time()
        try:
            detail = fn()
            self.steps.append(
                {
                    "id": step_id,
                    "name": name,
                    "ok": True,
                    "detail": detail,
                    "ms": int((time.time() - started) * 1000),
                }
            )
            print(f"  PASS  {name}", flush=True)
        except Exception as exc:  # noqa: BLE001 - 需要把任何失败都转成结构化报告
            self.failed = True
            self.steps.append(
                {
                    "id": step_id,
                    "name": name,
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "trace": traceback.format_exc(limit=8),
                    "ms": int((time.time() - started) * 1000),
                }
            )
            print(f"  FAIL  {name}: {type(exc).__name__}: {exc}", flush=True)
            raise

    def result(self) -> dict:
        return {
            "phase": self.phase,
            "ok": not self.failed,
            "steps": self.steps,
            "screenshots": self.screenshots,
        }


def assert_no_overflow(page, label: str) -> dict:
    metrics = page.evaluate(
        "() => ({ scrollWidth: document.documentElement.scrollWidth,"
        " innerWidth: window.innerWidth })"
    )
    require(
        metrics["scrollWidth"] <= metrics["innerWidth"],
        f"{label}: 横向溢出 scrollWidth={metrics['scrollWidth']} > innerWidth={metrics['innerWidth']}",
    )
    return metrics


def wait_toast(page, text: str, timeout: int = DEFAULT_TIMEOUT_MS) -> str:
    locator = page.locator(".toast-float", has_text=text).first
    locator.wait_for(state="visible", timeout=timeout)
    return locator.inner_text()


def goto_vault(page, url: str) -> None:
    page.goto(url, wait_until="networkidle")
    page.get_by_role("heading", name="音乐库", level=1).wait_for(
        state="visible", timeout=DEFAULT_TIMEOUT_MS
    )


def open_nav(page, aria_label: str, button_name: str, heading: str) -> None:
    nav = page.locator(f'nav[aria-label="{aria_label}"]')
    nav.get_by_role("button", name=button_name, exact=True).click()
    page.get_by_role("heading", name=heading, level=1).wait_for(
        state="visible", timeout=DEFAULT_TIMEOUT_MS
    )
    page.wait_for_timeout(250)


def rebind_from_sheet(page, candidate_text: str, _toast_title: str, target_name: str = "Apple Music") -> None:
    dialog = page.get_by_role("dialog", name="歌曲详情")
    dialog.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
    dialog.get_by_role("button", name="不对？挑一首替代").click()
    row = dialog.locator(".cand-row").filter(has_text=candidate_text).first
    row.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
    row.get_by_role("button", name="选这首").click()
    wait_toast(page, f"已同步到 {target_name}")


def close_sheet(page) -> None:
    dialog = page.get_by_role("dialog", name="歌曲详情")
    for _ in range(4):
        if dialog.count() == 0 or not dialog.is_visible():
            return
        try:
            dialog.get_by_role("button", name="关闭").click(timeout=2000)
        except Exception:  # noqa: BLE001 - 抽屉可能被重开，交给下一轮重试
            pass
        page.wait_for_timeout(350)
    require(
        dialog.count() == 0 or not dialog.is_visible(),
        "歌曲详情抽屉未能关闭",
    )


def assert_target_row(con: sqlite3.Connection, canonical_id: str, catalog_id: str) -> dict:
    rows = query(
        con,
        "SELECT platform, role, platform_track_id, sync_status, match_reason"
        " FROM platform_items WHERE canonical_track_id = ? AND role = 'target'",
        canonical_id,
    )
    require(len(rows) == 1, f"期望恰好 1 条目标记录，实际 {len(rows)} 条: {rows}")
    row = rows[0]
    require(row["platform"] == "apple_music", f"目标平台应为 apple_music: {row}")
    require(
        row["platform_track_id"] == catalog_id,
        f"目标目录 id 应为 {catalog_id}，实际 {row['platform_track_id']}",
    )
    require(row["sync_status"] == "synced", f"目标记录状态应为 synced: {row}")
    events = query(
        con,
        "SELECT resolution_stage, status, reason FROM sync_events"
        " WHERE canonical_track_id = ? ORDER BY created_at DESC LIMIT 1",
        canonical_id,
    )
    require(events and events[0]["status"] == "synced", f"最新同步事件应为 synced: {events}")
    return {"target": row, "latestEvent": events[0] if events else None}


# --------------------------------------------------------------------------- #
# 场景 1 + 2 + 3
# --------------------------------------------------------------------------- #


def phase_main(cfg: dict, runner: Runner) -> dict:
    url = cfg["url"]
    con = open_db(cfg["dbPath"])
    seed = {**FALLBACK_SEED_IDS, **(cfg.get("seedTrackIds") or {})}

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, executable_path=cfg.get("chromiumPath") or None
        )
        context = browser.new_context(viewport=DESKTOP)
        page = context.new_page()
        recorder = Recorder(url)
        recorder.attach(page)

        def s1_desktop() -> dict:
            goto_vault(page, url)
            page.locator(".song-row").filter(has_text="晴天").first.wait_for(
                state="visible", timeout=DEFAULT_TIMEOUT_MS
            )
            metrics = {"音乐库": assert_no_overflow(page, "音乐库@1280x800")}
            runner.shot(page, "s1-desktop-vault")
            for label, heading, slug in (
                ("同步动态", "同步动态", "activity"),
                ("平台连接", "平台连接与设置", "connections"),
            ):
                open_nav(page, "主导航", label, heading)
                metrics[label] = assert_no_overflow(page, f"{label}@1280x800")
                runner.shot(page, f"s1-desktop-{slug}")
            open_nav(page, "主导航", "音乐库", "音乐库")
            return metrics

        def s1_mobile() -> dict:
            page.set_viewport_size(MOBILE)
            page.wait_for_timeout(400)
            metrics = {}
            for label, heading, slug in (
                ("音乐库", "音乐库", "vault"),
                ("动态", "同步动态", "activity"),
                ("连接", "平台连接与设置", "connections"),
            ):
                open_nav(page, "移动端主导航", label, heading)
                metrics[label] = assert_no_overflow(page, f"{label}@390x844")
                runner.shot(page, f"s1-mobile-{slug}")
            open_nav(page, "移动端主导航", "音乐库", "音乐库")
            return metrics

        def s1_clean() -> dict:
            require(not recorder.page_errors, f"出现 pageerror: {recorder.page_errors}")
            require(
                not recorder.console_errors,
                f"出现 console error: {recorder.console_errors}",
            )
            bad = recorder.unexpected(lambda item: False)
            require(not bad, f"出现非预期 4xx/5xx 响应: {bad}")
            return {
                "pageErrors": len(recorder.page_errors),
                "consoleErrors": len(recorder.console_errors),
                "badResponses": len(recorder.bad_responses),
            }

        def s2_filter_and_rebind() -> dict:
            page.set_viewport_size(DESKTOP)
            page.wait_for_timeout(300)
            open_nav(page, "主导航", "音乐库", "音乐库")

            search = page.get_by_label("搜索音乐库")
            search.fill("夜曲")
            page.wait_for_timeout(600)
            require(
                page.locator(".song-row").filter(has_text="夜曲").count() == 1,
                "搜索「夜曲」应恰好命中 1 行",
            )
            require(
                page.locator(".song-row").filter(has_text="晴天").count() == 0,
                "搜索「夜曲」后不应再出现「晴天」",
            )
            runner.shot(page, "s2-search")

            page.get_by_role("button", name="清空").click()
            page.wait_for_timeout(600)
            require(
                page.locator(".song-row").count() == 4,
                f"清空搜索后应恢复 4 首预置曲目，实际 {page.locator('.song-row').count()} 行",
            )

            page.locator("button.seg-pill", has_text="需留意").click()
            page.wait_for_timeout(600)
            titles = sorted(page.locator(".song-row .song-title").all_inner_texts())
            require(
                titles == sorted(["夜曲", "七里香"]),
                f"「需留意」筛选应只剩 夜曲/七里香，实际 {titles}",
            )
            runner.shot(page, "s2-attention")

            page.locator(".song-row").filter(has_text="七里香").first.click()
            rebind_from_sheet(page, "七里香", "七里香")
            runner.shot(page, "s2-rebind-qilixiang")
            close_sheet(page)

            db_proof = assert_target_row(con, seed["七里香"], "am-1004")

            page.locator("button.seg-pill", has_text="全部").click()
            page.wait_for_timeout(600)
            row = page.locator(".song-row").filter(has_text="七里香").first
            require(
                row.locator("[aria-label='已同步']").count() == 1,
                "换绑后「七里香」行应显示已同步（quiet-heart）",
            )
            runner.shot(page, "s2-after-rebind")
            return {"titles": titles, "dbProof": db_proof}

        def s2_recent_strip_reset() -> dict:
            page.set_viewport_size(MOBILE)
            page.wait_for_timeout(500)
            page.locator("button.seg-pill", has_text="全部").click()
            page.wait_for_timeout(600)

            strip = page.locator(".h-strip")
            strip.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            before = strip.evaluate(
                "el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,"
                " scrollLeft: el.scrollLeft })"
            )
            require(
                before["scrollWidth"] > before["clientWidth"],
                f"移动视口下最近红心横条应可横向滚动: {before}",
            )
            # PR #80 起音乐库与最近红心横条按 createdAt DESC, id DESC 稳定排序；
            # 此前已换绑的「七里香」不会插队，「夜曲」仍保持在首位。
            initial_first = page.evaluate(
                "() => { const first = document.querySelector('.h-card .h-card-title');"
                " return first ? first.textContent : null; }"
            )
            require(
                initial_first == "夜曲",
                f"按入库时间稳定排序后首项应仍为「夜曲」，实际 {initial_first}",
            )
            strip.evaluate("el => { el.scrollLeft = el.scrollWidth; }")
            page.wait_for_timeout(350)
            scrolled = strip.evaluate("el => el.scrollLeft")
            require(scrolled > 0, f"横条应已滚动到右侧，实际 scrollLeft={scrolled}")
            runner.shot(page, "s2-strip-scrolled")

            page.locator(".song-row").filter(has_text="夜曲").first.click()
            rebind_from_sheet(page, "TWK970500103", "夜曲")

            page.wait_for_timeout(800)
            close_sheet(page)
            final = page.evaluate(
                "() => { const el = document.querySelector('.h-strip');"
                " const first = document.querySelector('.h-card .h-card-title');"
                " return { scrollLeft: el ? el.scrollLeft : -1,"
                " first: first ? first.textContent : null }; }"
            )
            require(
                final["first"] == "夜曲",
                f"换绑并关闭抽屉后首项仍应稳定保持为「夜曲」，实际 {final}",
            )
            runner.shot(page, "s2-strip-reset")
            db_proof = assert_target_row(con, seed["夜曲"], "am-1003")
            return {
                "before": before,
                "initialFirst": initial_first,
                "scrolled": scrolled,
                "after": final,
                "dbProof": db_proof,
            }

        def s3_ai_switch_persistence() -> dict:
            page.set_viewport_size(DESKTOP)
            page.wait_for_timeout(300)
            open_nav(page, "主导航", "平台连接", "平台连接与设置")

            switch = page.get_by_role("switch", name="AI 智能版本识别")
            switch.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            require(
                switch.get_attribute("aria-checked") == "true",
                "AI 智能版本识别默认应为开启",
            )
            switch.click()
            page.wait_for_function(
                "() => document.querySelector('[role=switch][aria-label=\"AI 智能版本识别\"]')"
                "?.getAttribute('aria-checked') === 'false'",
                timeout=DEFAULT_TIMEOUT_MS,
            )
            toast = wait_toast(page, "已关闭 AI 兜底，仅走复用记忆与精确直配")
            rows = query(
                con,
                "SELECT ai_fallback_enabled FROM user_settings WHERE user_id = 'default-user'",
            )
            require(rows, "关闭 AI 开关后 user_settings 应已有落盘行")
            require(
                rows[0]["ai_fallback_enabled"] == 0,
                f"ai_fallback_enabled 应落盘为 0，实际 {rows[0]['ai_fallback_enabled']}",
            )
            runner.shot(page, "s3-ai-off")

            page.reload(wait_until="networkidle")
            open_nav(page, "主导航", "平台连接", "平台连接与设置")
            switch = page.get_by_role("switch", name="AI 智能版本识别")
            require(
                switch.get_attribute("aria-checked") == "false",
                "刷新后 AI 智能版本识别应仍为关闭（持久化生效）",
            )
            rows_after = query(
                con,
                "SELECT ai_fallback_enabled FROM user_settings WHERE user_id = 'default-user'",
            )
            require(
                rows_after and rows_after[0]["ai_fallback_enabled"] == 0,
                f"刷新后 ai_fallback_enabled 仍应为 0: {rows_after}",
            )
            runner.shot(page, "s3-ai-off-after-reload")
            return {"toast": toast, "db": rows_after}

        def s3_sync_and_idempotency() -> dict:
            before_writes = context.request.get(f"{url}/__verify/write-stats").json()["byPlatform"]["apple_music"]

            page.locator("button.sync-pill").click()
            first_toast = wait_toast(page, "已同步 1 首新红心歌曲")
            after_first_writes = context.request.get(f"{url}/__verify/write-stats").json()["byPlatform"]["apple_music"]
            first_delta_total = after_first_writes["total"] - before_writes["total"]
            first_delta_simple = (
                after_first_writes["byTrack"].get("am-1005", {}).get("total", 0)
                - before_writes["byTrack"].get("am-1005", {}).get("total", 0)
            )
            first_delta_simple_added = (
                after_first_writes["byTrack"].get("am-1005", {}).get("added", 0)
                - before_writes["byTrack"].get("am-1005", {}).get("added", 0)
            )
            require(
                first_delta_simple == 1
                and first_delta_simple_added == 1
                and first_delta_total == 2,
                f"首轮同步应恰好真实新增 1 次 am-1005（含 1 次已存在确认 am-1001，合计 totalDelta=2），实际 totalDelta={first_delta_total}, simpleDelta={first_delta_simple}, simpleAdded={first_delta_simple_added}, stats={after_first_writes}",
            )

            new_rows = query(con, "SELECT id, title FROM canonical_tracks WHERE title = '简单爱'")
            require(len(new_rows) == 1, f"同步后应新增 1 首「简单爱」，实际 {new_rows}")
            new_id = new_rows[0]["id"]
            first_proof = assert_target_row(con, new_id, "am-1005")
            first_event = query(
                con,
                "SELECT resolution_stage, status, reason FROM sync_events"
                " WHERE canonical_track_id = ? ORDER BY created_at DESC LIMIT 1",
                new_id,
            )[0]
            require(
                first_event["resolution_stage"] == "deterministic",
                f"首次同步应走确定性直配，实际 {first_event}",
            )
            source_rows = query(
                con,
                "SELECT platform_track_id FROM platform_items"
                " WHERE canonical_track_id = ? AND role = 'source'",
                new_id,
            )
            require(
                len(source_rows) == 1
                and source_rows[0]["platform_track_id"] == "qs-simple-love-0001",
                f"源记录应恰好 1 条且 id 为 qs-simple-love-0001: {source_rows}",
            )
            runner.shot(page, "s3-after-first-sync")

            page.locator("button.sync-pill").click()
            second_toast = wait_toast(page, "音乐库已是最新状态")
            after_second_writes = context.request.get(f"{url}/__verify/write-stats").json()["byPlatform"]["apple_music"]
            second_delta_total = after_second_writes["total"] - after_first_writes["total"]
            require(
                second_delta_total == 0,
                f"第二轮幂等同步触发的真实外部 addToLibrary 增量必须为 0，实际 delta={second_delta_total}, before={after_first_writes}, after={after_second_writes}",
            )

            target_rows = query(
                con,
                "SELECT platform_track_id FROM platform_items"
                " WHERE canonical_track_id = ? AND role = 'target'",
                new_id,
            )
            require(
                len(target_rows) == 1,
                f"二次同步必须幂等：目标记录仍应恰好 1 条，实际 {target_rows}",
            )
            source_rows_again = query(
                con,
                "SELECT platform_track_id FROM platform_items"
                " WHERE canonical_track_id = ? AND role = 'source'",
                new_id,
            )
            require(
                len(source_rows_again) == 1,
                f"二次同步必须幂等：源记录仍应恰好 1 条，实际 {source_rows_again}",
            )
            total = query(con, "SELECT COUNT(*) AS n FROM canonical_tracks")
            require(
                total[0]["n"] == 5,
                f"曲库总数应保持 5 首（4 预置 + 1 新增），实际 {total[0]['n']}",
            )

            # 幂等的真正证据：第二轮必须在流水线层直接跳过写入，而不是再写一遍目标库。
            events = query(
                con,
                "SELECT resolution_stage, status, reason FROM sync_events"
                " WHERE canonical_track_id = ? ORDER BY created_at ASC",
                new_id,
            )
            require(
                len(events) == 2,
                f"两轮同步应恰好留下 2 条事件，实际 {len(events)} 条: {events}",
            )
            second_event = events[1]
            require(
                second_event["resolution_stage"] == "cache"
                and second_event["status"] == "synced"
                and "跳过写入" in second_event["reason"],
                f"第二轮应命中缓存并跳过写入，实际 {second_event}",
            )
            runner.shot(page, "s3-after-second-sync")
            return {
                "firstToast": first_toast,
                "secondToast": second_toast,
                "newCanonicalId": new_id,
                "firstProof": first_proof,
                "firstEvent": first_event,
                "secondEvent": second_event,
                "canonicalTotal": total[0]["n"],
            }

        runner.step("场景1 桌面 1280x800 三页布局无横向溢出", s1_desktop, "s1_desktop_layout")
        runner.step("场景1 移动 390x844 三页布局无横向溢出", s1_mobile, "s1_mobile_layout")
        runner.step("场景1 零 pageerror / 零 console error / 零非预期 4xx-5xx", s1_clean, "s1_clean_initial")
        runner.step("场景2 搜索 + 需留意筛选 + 详情抽屉手动换绑（落库与状态切 synced）", s2_filter_and_rebind, "s2_filter_and_rebind")
        runner.step("场景2 最近红心横条在换绑后保持入库顺序稳定", s2_recent_strip_reset, "s2_recent_strip_stable")
        runner.step("场景3 AI 开关点击落盘并在刷新后保持", s3_ai_switch_persistence, "s3_ai_switch_persistence")
        runner.step("场景3 触发同步写入 + 二次同步幂等", s3_sync_and_idempotency, "s3_sync_and_idempotency")
        runner.step("场景2-3 全程零 pageerror / 零 console error / 零非预期 4xx-5xx", s1_clean, "s3_clean_final")

        context.close()
        browser.close()
    con.close()
    return runner.result()


# --------------------------------------------------------------------------- #
# 场景 4
# --------------------------------------------------------------------------- #


def phase_auth(cfg: dict, runner: Runner) -> dict:
    url = cfg["url"]
    password = cfg["authPassword"]

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, executable_path=cfg.get("chromiumPath") or None
        )
        context = browser.new_context(viewport=DESKTOP)
        page = context.new_page()
        recorder = Recorder(url)
        recorder.attach(page)
        dialog = page.get_by_role("dialog", name="解锁音乐库控制台")

        def s4_unauthenticated() -> dict:
            res = context.request.get(f"{url}/v1/vault/tracks?limit=5")
            require(res.status == 401, f"未登录访问曲库应返回 401，实际 {res.status}")
            page.goto(url, wait_until="domcontentloaded")
            dialog.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            require(
                page.locator(".song-row").count() == 0,
                "未解锁时不应渲染任何曲目行",
            )
            runner.shot(page, "s4-locked")
            return {"tracksStatus": res.status}

        def s4_wrong_password() -> dict:
            page.get_by_label("管理员口令").fill("definitely-not-the-password")
            page.get_by_role("button", name="解锁并进入").click()
            error = page.locator(".inline-error").first
            error.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            text = error.inner_text()
            require(text.strip(), "错口令应展示非空错误提示")
            require(dialog.is_visible(), "错口令后应仍保持锁定浮层")
            require(page.locator(".song-row").count() == 0, "错口令后不应渲染曲目行")
            runner.shot(page, "s4-wrong-password")
            return {"error": text}

        def s4_correct_password() -> dict:
            page.get_by_label("管理员口令").fill(password)
            page.get_by_role("button", name="解锁并进入").click()
            dialog.wait_for(state="hidden", timeout=DEFAULT_TIMEOUT_MS)
            page.locator(".song-row").filter(has_text="晴天").first.wait_for(
                state="visible", timeout=DEFAULT_TIMEOUT_MS
            )
            res = context.request.get(f"{url}/v1/vault/tracks?limit=5")
            require(res.status == 200, f"登录后访问曲库应返回 200，实际 {res.status}")
            runner.shot(page, "s4-unlocked")
            return {"tracksStatus": res.status}

        def s4_logout() -> dict:
            res = context.request.post(f"{url}/v1/auth/logout")
            require(res.status == 200, f"登出应返回 200，实际 {res.status}")
            page.reload(wait_until="domcontentloaded")
            dialog.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            after = context.request.get(f"{url}/v1/vault/tracks?limit=5")
            require(after.status == 401, f"登出后访问曲库应恢复 401，实际 {after.status}")
            runner.shot(page, "s4-logged-out")
            return {"logoutStatus": res.status, "tracksStatusAfter": after.status}

        def s4_clean() -> dict:
            require(not recorder.page_errors, f"出现 pageerror: {recorder.page_errors}")
            allowed = {"/v1/vault/tracks", "/v1/auth/login", "/v1/activity", "/v1/settings",
                       "/v1/connections", "/v1/targets"}
            bad = recorder.unexpected(
                lambda item: item["status"] == 401
                and any(path in item["url"] for path in allowed)
            )
            require(not bad, f"出现非预期失败响应: {bad}")
            return {"badResponses": len(recorder.bad_responses)}

        runner.step("场景4 未登录 401 且控制台保持锁定", s4_unauthenticated, "s4_unauthenticated_401")
        runner.step("场景4 错误口令拒绝登录", s4_wrong_password, "s4_wrong_password")
        runner.step("场景4 正确口令在浏览器浮层解锁进入控制台", s4_correct_password, "s4_correct_password")
        runner.step("场景4 登出后恢复拦截", s4_logout, "s4_logout_revokes")
        runner.step("场景4 零 pageerror 且无非预期失败响应", s4_clean, "s4_auth_clean")

        context.close()
        browser.close()
    return runner.result()


# --------------------------------------------------------------------------- #
# 场景 5（前半）：重启后持久化
# --------------------------------------------------------------------------- #


def phase_persist(cfg: dict, runner: Runner) -> dict:
    url = cfg["url"]
    con = open_db(cfg["dbPath"])

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, executable_path=cfg.get("chromiumPath") or None
        )
        context = browser.new_context(viewport=DESKTOP)
        page = context.new_page()
        recorder = Recorder(url)
        recorder.attach(page)

        def s5_tracks_survive() -> dict:
            goto_vault(page, url)
            titles = sorted(page.locator(".song-row .song-title").all_inner_texts())
            expected = sorted(["晴天", "稻香", "夜曲", "七里香", "简单爱"])
            require(titles == expected, f"重启后曲库应完整保留 {expected}，实际 {titles}")
            for title in ("夜曲", "七里香"):
                row = page.locator(".song-row").filter(has_text=title).first
                require(
                    row.locator("[aria-label='已同步']").count() == 1,
                    f"重启后「{title}」应仍显示已同步",
                )
            # 重启后不仅曲目标题要保留，两次手动换绑选定的目标条目 ID 也必须原样保留。
            expected_targets = {
                "晴天": "am-1001",
                "稻香": "am-1002",
                "夜曲": "am-1003",
                "七里香": "am-1004",
                "简单爱": "am-1005",
            }
            target_rows = query(
                con,
                "SELECT c.title AS title, p.platform AS platform,"
                " p.platform_track_id AS platform_track_id, p.sync_status AS sync_status"
                " FROM platform_items p JOIN canonical_tracks c ON c.id = p.canonical_track_id"
                " WHERE p.role = 'target' ORDER BY c.title",
            )
            require(
                len(target_rows) == len(expected_targets),
                f"重启后目标条目应恰好 {len(expected_targets)} 条，实际 {len(target_rows)} 条: {target_rows}",
            )
            by_title = {row["title"]: row for row in target_rows}
            require(
                sorted(by_title) == sorted(expected_targets),
                f"重启后目标条目归属应与预期一致: {sorted(by_title)}",
            )
            for title, catalog_id in expected_targets.items():
                row = by_title[title]
                require(
                    row["platform"] == "apple_music",
                    f"重启后「{title}」目标平台应为 apple_music: {row}",
                )
                require(
                    row["platform_track_id"] == catalog_id,
                    f"重启后「{title}」目标条目 ID 应保留为 {catalog_id}，实际 {row['platform_track_id']}",
                )
                require(
                    row["sync_status"] == "synced",
                    f"重启后「{title}」目标条目状态应为 synced: {row}",
                )
            runner.shot(page, "s5-tracks-after-restart")
            return {"titles": titles, "targetRows": target_rows}

        def s5_settings_survive() -> dict:
            open_nav(page, "主导航", "平台连接", "平台连接与设置")
            switch = page.get_by_role("switch", name="AI 智能版本识别")
            require(
                switch.get_attribute("aria-checked") == "false",
                "重启后 AI 智能版本识别应仍为关闭",
            )
            rows = query(
                con,
                "SELECT ai_fallback_enabled FROM user_settings WHERE user_id = 'default-user'",
            )
            require(
                rows and rows[0]["ai_fallback_enabled"] == 0,
                f"重启后 ai_fallback_enabled 仍应为 0: {rows}",
            )
            res = context.request.get(f"{url}/v1/settings")
            require(res.status == 200, f"/v1/settings 应返回 200，实际 {res.status}")
            body = res.json()
            require(
                body.get("aiFallbackEnabled") is False,
                f"/v1/settings 应报告 aiFallbackEnabled=false: {body}",
            )
            runner.shot(page, "s5-settings-after-restart")
            return {"settings": body}

        def s5_clean() -> dict:
            require(not recorder.page_errors, f"出现 pageerror: {recorder.page_errors}")
            bad = recorder.unexpected(lambda item: False)
            require(not bad, f"出现非预期 4xx/5xx 响应: {bad}")
            return {"badResponses": len(recorder.bad_responses)}

        runner.step("场景5 重启后曲目完整保留（含两次换绑结果）", s5_tracks_survive, "s5_tracks_survive")
        runner.step("场景5 重启后设置完整保留", s5_settings_survive, "s5_settings_survive")
        runner.step("场景5 零 pageerror / 零非预期 4xx-5xx", s5_clean, "s5_persist_clean")

        context.close()
        browser.close()
    con.close()
    return runner.result()


# --------------------------------------------------------------------------- #
# 场景 5（后半）：敏感串扫描
# --------------------------------------------------------------------------- #


def phase_scan(cfg: dict, runner: Runner) -> dict:
    secrets: list[str] = cfg["secrets"]
    log_paths: list[str] = cfg.get("logPaths") or []
    db_paths: list[str] = cfg.get("dbPaths") or []
    scan_targets: list[dict] = cfg.get("scanTargets") or []
    http_routes = (
        "/v1/connections",
        "/v1/vault/tracks?limit=50",
        "/v1/activity?limit=50",
        "/v1/settings",
    )

    def s5_scan_logs() -> dict:
        require(log_paths, "未提供任何待扫描的服务端日志路径")
        missing = [log_path for log_path in log_paths if not Path(log_path).exists()]
        require(
            not missing,
            f"预期的服务端日志文件缺失，扫描无法覆盖（拒绝按空文件静默跳过）: {missing}",
        )
        findings = []
        scanned = 0
        for log_path in log_paths:
            path = Path(log_path)
            scanned += 1
            text = path.read_text(encoding="utf-8", errors="replace")
            for secret in secrets:
                if secret and secret in text:
                    findings.append({"source": log_path, "secret": "***"})
        require(
            not findings,
            f"服务端日志泄露了敏感串: {findings}（已扫描 {scanned} 个日志文件）",
        )
        require(scanned == len(log_paths), f"日志扫描数量不一致: {scanned}/{len(log_paths)}")
        return {"logFilesScanned": scanned, "secretsChecked": len(secrets)}

    def s5_scan_sqlite() -> dict:
        require(db_paths, "未提供任何待扫描的 SQLite 路径")
        missing_dbs = [db_path for db_path in db_paths if not Path(db_path).exists()]
        require(
            not missing_dbs,
            f"预期的 SQLite 文件缺失，扫描无法覆盖（拒绝静默跳过）: {missing_dbs}",
        )
        findings = []
        scanned_tables = 0
        for db_path in db_paths:
            con = open_db(db_path)
            try:
                tables = [
                    row["name"]
                    for row in con.execute(
                        "SELECT name FROM sqlite_master WHERE type = 'table'"
                        " AND name NOT LIKE 'sqlite_%'"
                    ).fetchall()
                ]
                for table in tables:
                    scanned_tables += 1
                    columns = [
                        row["name"]
                        for row in con.execute(f'PRAGMA table_info("{table}")').fetchall()
                    ]
                    if not columns:
                        continue
                    select = ", ".join(f'"{col}"' for col in columns)
                    for row in con.execute(f"SELECT {select} FROM \"{table}\"").fetchall():
                        for value in row:
                            if not isinstance(value, str):
                                continue
                            for secret in secrets:
                                if secret and secret in value:
                                    findings.append(
                                        {"source": f"{db_path}:{table}", "secret": "***"}
                                    )
            finally:
                con.close()
        require(
            not findings,
            f"SQLite 明文列泄露了敏感串: {findings}",
        )
        require(scanned_tables > 0, f"未扫描到任何 SQLite 表: {db_paths}")
        return {"databases": len(db_paths), "tablesScanned": scanned_tables}

    def s5_scan_http_responses() -> dict:
        require(scan_targets, "未提供任何待扫描的存活实例 URL")
        auth_scan_target = cfg.get("authScanTarget")
        findings = []
        scanned = 0
        headers_scanned = 0

        def check_response(label: str, res, expected_status: int) -> None:
            nonlocal scanned, headers_scanned
            require(
                res.status == expected_status,
                f"HTTP 脱敏扫描状态异常: {label} 预期 {expected_status} 实际 {res.status}",
            )
            body = res.text()
            scanned += 1
            for secret in secrets:
                if secret and secret in body:
                    findings.append({"source": f"{label} [body]", "secret": "***"})
            for header_name, header_value in res.headers.items():
                headers_scanned += 1
                header_text = f"{header_name}: {header_value}"
                for secret in secrets:
                    if secret and secret in header_text:
                        findings.append(
                            {"source": f"{label} [header:{header_name}]", "secret": "***"}
                        )

        with sync_playwright() as p:
            req = p.request.new_context()
            try:
                for target in scan_targets:
                    base = target["url"].rstrip("/")
                    name = target.get("name", base)
                    for route in http_routes:
                        check_response(f"{name}{route}", req.get(f"{base}{route}"), 200)
                    if target.get("expect429Search"):
                        check_response(
                            f"{name}/v1/targets/apple-music/search?q=晴天",
                            req.get(f"{base}/v1/targets/apple-music/search?q=晴天"),
                            429,
                        )
                if auth_scan_target:
                    base = auth_scan_target["url"].rstrip("/")
                    name = auth_scan_target.get("name", "auth")
                    pw = auth_scan_target["authPassword"]
                    for route in http_routes:
                        check_response(f"{name}(unauth){route}", req.get(f"{base}{route}"), 401)
                    check_response(
                        f"{name}(wrong-pw)/v1/auth/login",
                        req.post(f"{base}/v1/auth/login", data={"password": "wrong-scan-password"}),
                        401,
                    )
                    check_response(
                        f"{name}(login)/v1/auth/login",
                        req.post(f"{base}/v1/auth/login", data={"password": pw}),
                        200,
                    )
                    for route in http_routes:
                        check_response(f"{name}(authed){route}", req.get(f"{base}{route}"), 200)
                    check_response(
                        f"{name}(logout)/v1/auth/logout",
                        req.post(f"{base}/v1/auth/logout"),
                        200,
                    )
                    check_response(
                        f"{name}(post-logout)/v1/vault/tracks",
                        req.get(f"{base}/v1/vault/tracks?limit=5"),
                        401,
                    )
            finally:
                req.dispose()
        require(
            not findings,
            f"HTTP 响应体或响应头泄露了敏感串: {findings}（已扫描 {scanned} 个响应、{headers_scanned} 个响应头）",
        )
        return {
            "targets": len(scan_targets) + (1 if auth_scan_target else 0),
            "responsesScanned": scanned,
            "headersScanned": headers_scanned,
            "secretsChecked": len(secrets),
        }

    runner.step("场景5 服务端日志零敏感串泄露", s5_scan_logs, "s5_scan_logs")
    runner.step("场景5 SQLite 明文列零敏感串泄露", s5_scan_sqlite, "s5_scan_sqlite")
    runner.step("场景5 HTTP 响应体与响应头零敏感串泄露（含 401/429 与鉴权实例）", s5_scan_http_responses, "s5_scan_http_responses")
    return runner.result()


# --------------------------------------------------------------------------- #
# 场景 6：五平台连接卡片 + 按平台独立历史导入配置持久化 + 断开保曲库
# --------------------------------------------------------------------------- #


def phase_v21(cfg: dict, runner: Runner) -> dict:
    url = cfg["url"]
    con = open_db(cfg["dbPath"])
    platform_names = ("汽水音乐", "网易云音乐", "QQ 音乐", "Apple Music", "Spotify")

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, executable_path=cfg.get("chromiumPath") or None
        )
        context = browser.new_context(viewport=DESKTOP)
        page = context.new_page()
        recorder = Recorder(url)
        recorder.attach(page)

        def s6_five_platforms_desktop() -> dict:
            goto_vault(page, url)
            open_nav(page, "主导航", "平台连接", "平台连接与设置")
            for name in platform_names:
                card = page.locator("article.card").filter(has_text=name).first
                card.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
                require(
                    "已连接" in card.inner_text(),
                    f"桌面端「{name}」卡片应显示已连接: {card.inner_text()}",
                )
            metrics = assert_no_overflow(page, "五平台连接@1280x800")
            runner.shot(page, "s6-five-platforms-desktop")
            return {"platforms": list(platform_names), "metrics": metrics}

        def s6_five_platforms_mobile() -> dict:
            page.set_viewport_size(MOBILE)
            page.wait_for_timeout(350)
            for name in platform_names:
                card = page.locator("article.card").filter(has_text=name).first
                require(card.is_visible(), f"移动端「{name}」卡片应可见")
            metrics = assert_no_overflow(page, "五平台连接@390x844")
            runner.shot(page, "s6-five-platforms-mobile")
            return {"metrics": metrics}

        def s6_per_platform_import_persistence() -> dict:
            page.set_viewport_size(DESKTOP)
            page.wait_for_timeout(250)
            source_group = page.get_by_role("radiogroup", name="历史导入来源")
            source_group.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            scope_group = page.get_by_role("radiogroup", name="同步起点")

            source_group.get_by_role("radio", name="汽水音乐").click()
            scope_group.get_by_role("radio", name="从指定日期起").click()
            date_input = page.get_by_label("起始日期")
            date_input.fill("2025-06-01")
            page.wait_for_timeout(200)

            source_group.get_by_role("radio", name="网易云音乐").click()
            scope_group.get_by_role("radio", name="全部历史").click()
            page.wait_for_timeout(200)

            page.reload(wait_until="networkidle")
            open_nav(page, "主导航", "平台连接", "平台连接与设置")
            source_group = page.get_by_role("radiogroup", name="历史导入来源")
            scope_group = page.get_by_role("radiogroup", name="同步起点")
            require(
                source_group.get_by_role("radio", name="网易云音乐").get_attribute("aria-checked")
                == "true",
                "刷新后历史导入来源应仍选中网易云音乐",
            )
            require(
                scope_group.get_by_role("radio", name="全部历史").get_attribute("aria-checked")
                == "true",
                "刷新后网易云音乐历史起点应保持为全部历史",
            )

            source_group.get_by_role("radio", name="汽水音乐").click()
            require(
                scope_group.get_by_role("radio", name="从指定日期起").get_attribute("aria-checked")
                == "true",
                "切回汽水音乐后历史起点应保持为从指定日期起",
            )
            persisted_date = page.get_by_label("起始日期").input_value()
            require(
                persisted_date == "2025-06-01",
                f"汽水音乐起始日期应持久化为 2025-06-01，实际 {persisted_date}",
            )
            runner.shot(page, "s6-per-platform-import-persisted")
            return {"qishuiSinceDate": persisted_date, "neteaseScope": "all"}

        def s6_disconnect_preserves_vault() -> dict:
            before_total = query(con, "SELECT COUNT(*) AS n FROM canonical_tracks")[0]["n"]
            require(before_total >= 4, f"断开前曲库至少应有 4 首，实际 {before_total}")
            res = context.request.delete(f"{url}/v1/connections/qq")
            require(res.status == 200, f"断开 QQ 音乐应返回 200，实际 {res.status}")
            body = res.json()
            require(body.get("disconnected") is True, f"断开响应应为 disconnected=true: {body}")

            page.reload(wait_until="networkidle")
            open_nav(page, "主导航", "平台连接", "平台连接与设置")
            qq_card = page.locator("article.card").filter(has_text="QQ 音乐").first
            qq_card.wait_for(state="visible", timeout=DEFAULT_TIMEOUT_MS)
            require(
                "未连接" in qq_card.inner_text(),
                f"断开后 QQ 音乐卡片应显示未连接: {qq_card.inner_text()}",
            )
            after_total = query(con, "SELECT COUNT(*) AS n FROM canonical_tracks")[0]["n"]
            require(
                after_total == before_total,
                f"断开连接不得删除 Vault 曲库（断开前 {before_total}，断开后 {after_total}）",
            )
            api_tracks = context.request.get(f"{url}/v1/vault/tracks?limit=20")
            require(api_tracks.status == 200, f"断开后查询曲库应返回 200，实际 {api_tracks.status}")
            require(
                api_tracks.json().get("total") == before_total,
                f"断开后 API 曲库总数应保持 {before_total}",
            )
            runner.shot(page, "s6-after-disconnect-vault-preserved")
            return {"beforeTotal": before_total, "afterTotal": after_total}

        def s6_clean() -> dict:
            require(not recorder.page_errors, f"出现 pageerror: {recorder.page_errors}")
            require(not recorder.console_errors, f"出现 console error: {recorder.console_errors}")
            bad = recorder.unexpected(lambda item: False)
            require(not bad, f"出现非预期 4xx/5xx 响应: {bad}")
            return {"badResponses": len(recorder.bad_responses)}

        runner.step("场景6 桌面 1280x800 五平台连接卡片全展示且无溢出", s6_five_platforms_desktop, "s6_five_platforms_desktop")
        runner.step("场景6 移动 390x844 五平台连接卡片无横向溢出", s6_five_platforms_mobile, "s6_five_platforms_mobile")
        runner.step("场景6 按平台独立历史导入状态与起始日期刷新持久化", s6_per_platform_import_persistence, "s6_per_platform_import_persistence")
        runner.step("场景6 断开 QQ 音乐后状态更新且完整保留 Vault 曲库", s6_disconnect_preserves_vault, "s6_disconnect_preserves_vault")
        runner.step("场景6 零 pageerror / 零 console error / 零非预期 4xx-5xx", s6_clean, "s6_v21_clean")

        context.close()
        browser.close()
    con.close()
    return runner.result()


# --------------------------------------------------------------------------- #
# 场景 7：多目标 429 冷却跨路由隔离 + Apple 搜歌零个人头 + 单曲 400 不阻塞 + 零恐吓文案
# --------------------------------------------------------------------------- #


def phase_antiban(cfg: dict, runner: Runner) -> dict:
    url = cfg["url"]
    con = open_db(cfg["dbPath"])
    scary_terms = ("封号", "风控", "黑名单", "违规")

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, executable_path=cfg.get("chromiumPath") or None
        )
        context = browser.new_context(viewport=DESKTOP)
        page = context.new_page()
        recorder = Recorder(url)
        recorder.attach(page)

        def s7_multitarget_429_and_single_400() -> dict:
            res = context.request.post(f"{url}/v1/sync/run", data={})
            require(res.status == 200, f"/v1/sync/run 应返回 200，实际 {res.status}")
            body = res.json()
            require(body.get("status") == "aborted", f"单目标 429 应返回 status=aborted: {body}")
            require(body.get("aborted") is True, f"单目标 429 应返回 aborted=true: {body}")
            require(
                "apple_music" in (body.get("rateLimitedTargets") or []),
                f"rateLimitedTargets 应包含 apple_music: {body}",
            )

            stats_res = context.request.get(f"{url}/__verify/antiban-stats")
            stats = stats_res.json()
            added_ids = stats.get("spotifyAddedIds") or []
            require(
                "sp-1001" in added_ids and "sp-1002" in added_ids,
                f"Apple 429 且中间单曲 400 时，健康目标 Spotify 仍应写入 sp-1001 与 sp-1002，实际 {added_ids}",
            )
            require(
                "sp-bad-400" not in added_ids,
                f"单曲 400 曲目不应出现在成功写入列表中: {added_ids}",
            )

            # P1-3：必须直接断言临时 SQLite platform_items 的真实 sync_status，不得只查 mock ID。
            spotify_rows = query(
                con,
                "SELECT c.title AS title, p.platform_track_id AS platform_track_id,"
                " p.sync_status AS sync_status"
                " FROM platform_items p JOIN canonical_tracks c ON c.id = p.canonical_track_id"
                " WHERE p.role = 'target' AND p.platform = 'spotify'",
            )
            by_title = {row["title"]: row for row in spotify_rows}
            for expected_title, expected_id in (("晴天", "sp-1001"), ("稻香", "sp-1002")):
                row = by_title.get(expected_title)
                require(
                    row is not None
                    and row["platform_track_id"] == expected_id
                    and row["sync_status"] == "synced",
                    f"SQLite 中 Spotify 曲目「{expected_title}」({expected_id}) 应为 sync_status='synced'，实际 {row}",
                )
            bad_target = by_title.get("单曲异常测试")
            require(
                bad_target is None or bad_target["sync_status"] != "synced",
                f"SQLite 中单曲 400 曲目不得为 synced，实际 {bad_target}",
            )

            cursor_rows = query(
                con,
                "SELECT cursor FROM platform_accounts WHERE user_id = 'default-user' AND platform = 'qishui'",
            )
            require(
                cursor_rows and cursor_rows[0]["cursor"] == "antiban-cursor-before",
                f"存在 429 目标时源平台游标必须冻结为 antiban-cursor-before，实际 {cursor_rows}",
            )

            bad_events = query(
                con,
                "SELECT e.status, c.title FROM sync_events e"
                " JOIN canonical_tracks c ON c.id = e.canonical_track_id"
                " WHERE c.title = '单曲异常测试' AND e.target_platform = 'spotify'",
            )
            require(
                bad_events and bad_events[0]["status"] == "failed",
                f"单曲 400 曲目应记录为 failed: {bad_events}",
            )
            return {
                "rateLimitedTargets": body.get("rateLimitedTargets"),
                "spotifyAddedIds": added_ids,
                "spotifyDbRows": spotify_rows,
                "qishuiCursor": cursor_rows[0]["cursor"],
                "appleSearchCallsAfterSync": stats.get("appleSearchCalls"),
            }

        def s7_apple_catalog_headers() -> dict:
            # 走真实校验路由触发一次个人库 checkAuth 出站请求，对比公开目录 search 与个人校验请求头。
            verify_res = context.request.post(f"{url}/v1/connections/apple-music/verify")
            require(
                verify_res.status == 200 and verify_res.json().get("valid") is True,
                f"Apple 真实 adapter checkAuth 校验应返回 200 valid=true，实际 {verify_res.status} {verify_res.text()}",
            )
            res = context.request.get(f"{url}/__verify/antiban-stats")
            require(res.status == 200, f"antiban-stats 应返回 200，实际 {res.status}")
            stats = res.json()
            captured = stats.get("capturedAppleRequests") or []
            catalog_reqs = [item for item in captured if item.get("kind") == "catalog_search"]
            personal_reqs = [item for item in captured if item.get("kind") == "personal_check_auth"]
            require(
                len(catalog_reqs) >= 1,
                f"未抓取到真实 AppleMusicWebAdapter.searchCatalog 出站请求: {captured}",
            )
            require(
                len(personal_reqs) >= 1,
                f"未抓取到真实 AppleMusicWebAdapter.checkAuth 出站请求: {captured}",
            )
            for item in catalog_reqs:
                keys_lower = {k.lower() for k in item.get("headerKeys", [])}
                require(
                    not item.get("hasMediaUserToken")
                    and not item.get("hasMusicUserToken")
                    and "media-user-token" not in keys_lower
                    and "music-user-token" not in keys_lower,
                    f"Apple 真实搜歌出站请求不得包含个人 User-Token: {item}",
                )
                ua = str(item.get("userAgent") or "")
                require(
                    "Chrome/" in ua and "node" not in ua.lower(),
                    f"Apple 真实搜歌出站 User-Agent 应为桌面 Chrome（非 node）: {ua}",
                )
            personal = personal_reqs[0]
            require(
                personal.get("hasMediaUserToken") and personal.get("hasMusicUserToken"),
                f"Apple 真实个人校验出站请求应包含个人 User-Token: {personal}",
            )
            return {
                "catalogRequests": catalog_reqs,
                "personalRequests": personal_reqs,
            }

        def s7_cross_route_429_isolation() -> dict:
            before = context.request.get(f"{url}/__verify/antiban-stats").json()["appleSearchCalls"]
            search_res = context.request.get(f"{url}/v1/targets/apple-music/search?q=晴天")
            require(
                search_res.status == 429,
                f"冷却期内 /v1/targets/apple-music/search 应直接返回 429，实际 {search_res.status}",
            )
            after = context.request.get(f"{url}/__verify/antiban-stats").json()["appleSearchCalls"]
            require(
                after == before,
                f"冷却期内搜歌路由不应再次调用上游 mock（before={before}, after={after}）",
            )
            return {"status": search_res.status, "appleSearchCallsBefore": before, "after": after}

        def s7_zero_scary_copy() -> dict:
            goto_vault(page, url)
            vault_text = page.locator("body").inner_text()
            hits_vault = [term for term in scary_terms if term in vault_text]
            require(not hits_vault, f"音乐库页出现恐吓文案: {hits_vault}")
            runner.shot(page, "s7-antiban-vault")

            open_nav(page, "主导航", "同步动态", "同步动态")
            activity_text = page.locator("body").inner_text()
            hits_activity = [term for term in scary_terms if term in activity_text]
            require(not hits_activity, f"同步动态页出现恐吓文案: {hits_activity}")
            require(
                "单曲异常测试" in activity_text,
                "同步动态页应展示真实歌名「单曲异常测试」而非通用占位",
            )
            runner.shot(page, "s7-antiban-activity")

            open_nav(page, "主导航", "平台连接", "平台连接与设置")
            conn_text = page.locator("body").inner_text()
            hits_conn = [term for term in scary_terms if term in conn_text]
            require(not hits_conn, f"平台连接页出现恐吓文案: {hits_conn}")
            return {"scaryTermsChecked": list(scary_terms), "hits": 0}

        def s7_clean() -> dict:
            require(not recorder.page_errors, f"出现 pageerror: {recorder.page_errors}")
            bad = recorder.unexpected(
                lambda item: item["status"] == 429
                and "/v1/targets/apple-music/search" in item["url"]
            )
            require(not bad, f"出现非预期 4xx/5xx 响应: {bad}")
            return {"badResponses": len(recorder.bad_responses)}

        runner.step("场景7 多目标 Apple 429 隔离 + 健康 Spotify 续写 + 单曲 400 不阻塞 + 游标冻结", s7_multitarget_429_and_single_400, "s7_multitarget_429_and_single_400")
        runner.step("场景7 真实 AppleMusicWebAdapter 搜歌出站头剥离个人 User-Token", s7_apple_catalog_headers, "s7_apple_catalog_headers")
        runner.step("场景7 冷却期内搜歌路由直接返回 429 且零新增上游调用", s7_cross_route_429_isolation, "s7_cross_route_429_isolation")
        runner.step("场景7 界面零恐吓文案且同步动态展示真实歌名", s7_zero_scary_copy, "s7_zero_scary_copy")
        runner.step("场景7 零 pageerror 且无非预期失败响应", s7_clean, "s7_antiban_clean")

        context.close()
        browser.close()
    con.close()
    return runner.result()


PHASES = {
    "main": phase_main,
    "auth": phase_auth,
    "persist": phase_persist,
    "v21": phase_v21,
    "antiban": phase_antiban,
    "scan": phase_scan,
}


def main() -> int:
    parser = argparse.ArgumentParser(description="music-pilot v2 确定性 E2E 驱动")
    parser.add_argument("--phase", required=True, choices=sorted(PHASES))
    parser.add_argument("--config", required=True, help="JSON 配置文件路径")
    parser.add_argument("--out", required=True, help="结果 JSON 输出路径")
    parser.add_argument(
        "--run-id",
        default="",
        help="本次编排运行的唯一标识；写入结果 JSON 供上层校验结果新鲜度",
    )
    args = parser.parse_args()

    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    runner = Runner(args.phase, cfg["evidenceDir"])
    print(f"[e2e-driver] phase={args.phase}", flush=True)

    payload: dict
    try:
        payload = PHASES[args.phase](cfg, runner)
    except Exception as exc:  # noqa: BLE001 - 失败也要写出结构化报告
        payload = runner.result()
        payload["ok"] = False
        payload["fatal"] = f"{type(exc).__name__}: {exc}"
        payload["trace"] = traceback.format_exc(limit=10)

    payload["runId"] = args.run_id
    out_path = Path(args.out)
    # 写入前守卫：结果文件若已是符号链接（含悬空链接），拒绝跟随写入，
    # 否则 write_text 会顺着链接把内容落进受保护目录（例如 ~/.music-pilot）。
    if out_path.is_symlink():
        print(
            "[e2e-driver] 拒绝写入结果文件：目标是符号链接（会跟随写入受保护目录）："
            f"{out_path}",
            file=sys.stderr,
            flush=True,
        )
        return 1
    out_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
