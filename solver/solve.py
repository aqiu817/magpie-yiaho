# yiaho WAF (o2switch Tiger Protect) 求解器：curl_cffi chrome 指纹三步
#   1. GET 页面拿 challengeHash
#   2. POST get-chl 拿挑战 payload
#   3. node runner.cjs 在桩 DOM 里算出 response -> POST verify-response
# 成功输出通行 cookie 串（o2s-chl=...）到 stdout，任何一步失败退出码 1。
# 依赖：pip install curl_cffi（宿主环境须有 python3 + 该包）
import json
import os
import re
import subprocess
import sys
import tempfile

try:
    from curl_cffi import requests
except ImportError:
    print(json.dumps({"ok": False, "error": "curl_cffi not installed"}))
    sys.exit(1)

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"
PAGE = "https://www.yiaho.com/en/free-gpt-6/"
BASE_HEADERS = {
    "accept-language": "en-US,en;q=0.9",
    "sec-ch-ua": '"Chromium";v="143", "Google Chrome";v="143", "Not A(Brand";v="24"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "upgrade-insecure-requests": "1",
}


def fail(msg):
    print(json.dumps({"ok": False, "error": msg}))
    sys.exit(1)


def main():
    solver_dir = os.path.dirname(os.path.abspath(__file__))
    runner = os.path.join(solver_dir, "runner.cjs")
    crypto = os.path.join(solver_dir, "crypto-js.min.js")

    s = requests.Session(impersonate="chrome")
    r1 = s.get(PAGE, headers={"user-agent": UA, **BASE_HEADERS,
                              "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                              "sec-fetch-dest": "document", "sec-fetch-mode": "navigate",
                              "sec-fetch-site": "none"})
    m = re.search(r"const challengeHash = '([^']+)'", r1.text)
    if not m:
        fail(f"page {r1.status_code} no challengeHash")

    r2 = s.post("https://www.yiaho.com/o2s-cgi/security-challenge?a=get-chl",
                headers={"user-agent": UA, "content-type": "application/x-www-form-urlencoded",
                         "referer": PAGE, "x-requested-with": "XMLHttpRequest",
                         "sec-fetch-dest": "empty", "sec-fetch-mode": "cors",
                         "sec-fetch-site": "same-origin", "accept": "*/*", **BASE_HEADERS},
                data={"chl-type": "js", "chl-hash": m.group(1)})
    try:
        j2 = r2.json()
    except Exception:
        fail(f"get-chl {r2.status_code} non-JSON")
    if "payload" not in j2:
        fail(f"get-chl no payload: {r2.text[:120]}")

    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as f:
        f.write(j2["payload"])
        payload_path = f.name

    out = subprocess.run(["node", runner, payload_path, crypto],
                         capture_output=True, text=True, timeout=60)
    os.unlink(payload_path)
    try:
        ans = json.loads(out.stdout)
    except Exception:
        fail(f"runner bad output: {out.stdout[:120]} {out.stderr[:120]}")
    fv = ans.get("formValues", {})
    resp_val = fv.get("#js-chl-response")
    id_val = fv.get("#js-chl-id")
    if resp_val is None or id_val is None:
        fail(f"runner missing fields: {out.stdout[:150]}")

    r3 = s.post("https://www.yiaho.com/o2s-cgi/security-challenge?a=verify-response",
                headers={"user-agent": UA, "content-type": "application/x-www-form-urlencoded",
                         "referer": PAGE, "origin": "https://www.yiaho.com",
                         "x-requested-with": "XMLHttpRequest", "sec-fetch-dest": "empty",
                         "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin",
                         "accept": "*/*", **BASE_HEADERS},
                data={"chl-type": "js", "chl-hash": m.group(1), "chl-current-url": PAGE,
                      "js-chl-response": str(resp_val), "js-chl-id": str(id_val)})
    if r3.status_code != 200:
        fail(f"verify {r3.status_code}")
    cookie_str = "; ".join(f"{k}={v}" for k, v in s.cookies.items())
    if "o2s-chl" not in cookie_str:
        fail("verify 200 but no o2s-chl cookie")
    print(json.dumps({"ok": True, "cookie": cookie_str}))


if __name__ == "__main__":
    main()
