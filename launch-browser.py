#!/usr/bin/env python3
"""Launch a headful Chromium browser for manual exploration.
Playwright Python must be installed: pip install playwright && playwright install chromium
"""

import subprocess
import sys

def main():
    # Ensure playwright is installed
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("Installing playwright...")
        subprocess.check_call([sys.executable, "-m", "pip", "install", "playwright"])
        subprocess.check_call([sys.executable, "-m", "playwright", "install", "chromium"])
        from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=False, slow_mo=0)
        page = browser.new_page()

        # Go to a blank page or common starting point
        page.goto("about:blank")
        print("🌐 Browser launched — headful, interactive.")
        print("   The browser window is yours. Close it (Ctrl+C) when done.")
        print("   Open any URL in the address bar, interact freely.")
        print()

        try:
            # Keep alive until user closes the browser or hits Ctrl+C
            input("Press Enter to close the browser...")
        except KeyboardInterrupt:
            print("\n👋 Closing...")

        browser.close()

if __name__ == "__main__":
    main()
