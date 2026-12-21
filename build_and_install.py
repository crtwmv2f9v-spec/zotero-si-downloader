#!/usr/bin/env python3
"""打包并校验 Zotero SI PDF 一键下载插件 (.xpi)。

用法:
    python3 build_and_install.py          # 打包至 dist/zotero-si-downloader.xpi 并执行语法与清单校验
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
XPI_PATH = DIST / "zotero-si-downloader.xpi"

PACKAGE_ITEMS = [
    "manifest.json",
    "bootstrap.js",
    "content/auth-dialog.xhtml",
    "content/icons/si-button.svg",
    "content/icons/pdf-button.svg",
    "content/scripts/auth-dialog.js",
    "content/scripts/download-engine.js",
    "content/scripts/publishers.js",
    "content/scripts/download-tasks.js",
    "content/scripts/task-panel.js",
    "content/scripts/si-downloader.js",
]


def validate_sources(*, require_node: bool = False) -> dict:
    manifest_file = ROOT / "manifest.json"
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    zotero_cfg = manifest["applications"]["zotero"]
    addon_id = zotero_cfg["id"]
    assert addon_id == "zotero-si-downloader@researchtools.local", f"Unexpected addon id: {addon_id}"
    update_url = zotero_cfg.get("update_url", "")
    assert isinstance(update_url, str) and update_url.startswith("https://"), (
        f"Zotero 7-10 Extension.sys.mjs requires applications.zotero.update_url (https://...); got: {update_url!r}"
    )
    strict_max = zotero_cfg.get("strict_max_version", "")
    assert isinstance(strict_max, str) and strict_max.strip(), (
        "Zotero 7-10 Extension.sys.mjs requires applications.zotero.strict_max_version"
    )

    packaged = set(PACKAGE_ITEMS)
    for icon_rel in (manifest.get("icons") or {}).values():
        assert icon_rel in packaged, f"Manifest icon missing from PACKAGE_ITEMS: {icon_rel}"

    # Verify every chrome://zotero-si-downloader/content/... reference exists in PACKAGE_ITEMS
    chrome_ref_re = re.compile(r"chrome://zotero-si-downloader/(content/[A-Za-z0-9._/-]+)")
    for rel in PACKAGE_ITEMS:
        src = ROOT / rel
        if not src.is_file():
            raise FileNotFoundError(f"Missing required plugin file: {src}")
        if src.suffix.lower() in {".js", ".xhtml", ".json"}:
            text = src.read_text(encoding="utf-8")
            for match in chrome_ref_re.finditer(text):
                ref_path = match.group(1)
                assert ref_path in packaged, f"{rel} references {ref_path} which is missing from PACKAGE_ITEMS"
                assert (ROOT / ref_path).is_file(), f"{rel} references missing file: {ref_path}"

    # XML well-formedness check for XHTML & SVG
    for rel in ("content/auth-dialog.xhtml", "content/icons/si-button.svg", "content/icons/pdf-button.svg"):
        ET.fromstring((ROOT / rel).read_text(encoding="utf-8"))

    # JS syntax check via node
    node = shutil.which("node")
    if require_node and not node:
        raise RuntimeError("Node.js is required (--require-node) for JS syntax validation, but `node` was not found in PATH")
    if node:
        for rel in (item for item in PACKAGE_ITEMS if item.endswith(".js")):
            proc = subprocess.run([node, "--check", str(ROOT / rel)], capture_output=True, text=True)
            if proc.returncode != 0:
                raise RuntimeError(f"JS syntax error in {rel}:\n{proc.stderr}")

    return manifest


def build_xpi(*, require_node: bool = False) -> Path:
    manifest = validate_sources(require_node=require_node)
    DIST.mkdir(parents=True, exist_ok=True)
    if XPI_PATH.exists():
        XPI_PATH.unlink()

    with zipfile.ZipFile(XPI_PATH, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for rel in PACKAGE_ITEMS:
            src = ROOT / rel
            if not src.is_file():
                raise FileNotFoundError(f"Missing required plugin file: {src}")
            zf.write(src, arcname=rel)

    print(f"✓ Built {XPI_PATH} ({XPI_PATH.stat().st_size} bytes) — v{manifest['version']}")
    return XPI_PATH


def is_zotero_running() -> bool:
    for cmd in (["pgrep", "-x", "zotero"], ["pgrep", "-f", "/Zotero.app/Contents/MacOS/zotero"]):
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode == 0 and proc.stdout.strip():
                return True
        except FileNotFoundError:
            pass
    return False


def atomic_copy_xpi(src: Path, dst: Path) -> None:
    tmp = dst.parent / f".{dst.name}.tmp.{os.getpid()}"
    try:
        shutil.copy2(src, tmp)
        os.replace(tmp, dst)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        xpi = build_xpi(require_node="--require-node" in sys.argv)
        if "--install-profile" in sys.argv:
            force = "--force" in sys.argv
            zotero_running = is_zotero_running()
            if zotero_running and not force:
                print(
                    "⚠ 检测到 Zotero 正在运行，已跳过直接覆盖 Profile/extensions/*.xpi！\n"
                    "  原因：运行中直接覆写 .xpi 会破坏 Gecko 的 nsIZipReaderCache，导致打开 auth-dialog.xhtml 时出现空白 'Problem loading page'。\n"
                    "  推荐方式：\n"
                    f"    1) 在 Zotero 中通过「工具 → 插件 → 齿轮 → 从文件安装插件」安装 {xpi}（支持免重启热更新）；\n"
                    "    2) 或先完全退出 Zotero (⌘Q) 后再执行 --install-profile；\n"
                    "    3) 或加 --force 强制覆盖后立即重启 Zotero。",
                    file=sys.stderr,
                )
                sys.exit(2)

            for prof in Path.home().glob("Library/Application Support/Zotero/Profiles/*.default*"):
                ext_dir = prof / "extensions"
                if ext_dir.is_dir():
                    dst = ext_dir / "zotero-si-downloader@researchtools.local.xpi"
                    atomic_copy_xpi(xpi, dst)
                    sc = prof / "startupCache"
                    if sc.is_dir():
                        shutil.rmtree(sc, ignore_errors=True)
                    print(f"✓ Atomically installed into {dst} (startupCache cleared)")
            if zotero_running:
                print("⚠ Zotero 仍在运行：请立即重启 Zotero 以刷新插件 ZIP 缓存！", file=sys.stderr)
    except Exception as exc:
        print(f"✗ Build failed: {exc}", file=sys.stderr)
        sys.exit(1)
