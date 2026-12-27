/** Fixed persistent Python 3 worker with authenticated localhost tool-callback bridge. */
export const KERNEL_BRIDGE_SOURCE = String.raw`
import ast
import contextlib
import io
import json
import os
import re
import socket
import sys
import traceback

MAX_OUTPUT_BYTES = 64 * 1024
MAX_LINE_BYTES = 16 * 1024 * 1024
VALID_TOOL_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")


def truncate_utf8(text: str, limit: int) -> tuple[str, bool]:
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) <= limit:
        return text, False
    return encoded[:limit].decode("utf-8", errors="ignore"), True


class _ToolsProxy:
    """Proxy exposing host session tools as synchronous tools.<name>(**kwargs) calls."""

    def __init__(self, call_fn):
        object.__setattr__(self, "_call_fn", call_fn)

    def __getattr__(self, name: str):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        if not VALID_TOOL_NAME.match(name):
            raise AttributeError(f"Invalid tool name: {name!r}")
        call_fn = object.__getattribute__(self, "_call_fn")

        def _invoke(*args, **kwargs):
            if args:
                if len(args) == 1 and not kwargs and isinstance(args[0], dict):
                    payload = args[0]
                else:
                    raise TypeError(f"tools.{name}() expects keyword arguments or a single dict")
            else:
                payload = kwargs
            return call_fn(name, payload)

        return _invoke

    def __repr__(self) -> str:
        return "<ToolsProxy>"


def _read_json_line(sock: socket.socket) -> dict:
    chunks = bytearray()
    while True:
        chunk = sock.recv(65536)
        if not chunk:
            break
        nl = chunk.find(b"\n")
        if nl != -1:
            chunks.extend(chunk[:nl])
            break
        chunks.extend(chunk)
        if len(chunks) > MAX_LINE_BYTES:
            raise RuntimeError("Tool callback response exceeded maximum size")
    if not chunks:
        raise RuntimeError("Tool callback server closed connection without a response")
    return json.loads(chunks.decode("utf-8"))


def _make_bridge_caller(host: str, port: int, token: str):
    def _call_tool(tool_name: str, args: dict):
        request = json.dumps(
            {"token": token, "tool": tool_name, "args": args},
            ensure_ascii=False,
        ).encode("utf-8") + b"\n"
        with socket.create_connection((host, port), timeout=120.0) as sock:
            sock.settimeout(None)
            sock.sendall(request)
            response = _read_json_line(sock)
        if not response.get("ok"):
            error_msg = response.get("error") or f"Tool '{tool_name}' failed"
            raise RuntimeError(str(error_msg))
        return response.get("result")

    return _call_tool


def _new_namespace(tools_proxy: _ToolsProxy) -> dict:
    return {
        "__name__": "__main__",
        "__builtins__": __builtins__,
        "tools": tools_proxy,
    }


def _execute_code(code: str, namespace: dict) -> tuple[bool, str, str, str | None, str | None, bool]:
    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    result_repr = None
    error_text = None
    ok = True

    with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
        try:
            tree = ast.parse(code, filename="<python_exec>", mode="exec")
            if tree.body and isinstance(tree.body[-1], ast.Expr):
                last_expr = tree.body.pop()
                if tree.body:
                    compiled = compile(tree, filename="<python_exec>", mode="exec")
                    exec(compiled, namespace)
                expr_code = compile(ast.Expression(last_expr.value), filename="<python_exec>", mode="eval")
                value = eval(expr_code, namespace)
                if value is not None:
                    result_repr = repr(value)
            else:
                compiled = compile(tree, filename="<python_exec>", mode="exec")
                exec(compiled, namespace)
        except BaseException as exc:
            if isinstance(exc, KeyboardInterrupt):
                raise
            ok = False
            error_text = traceback.format_exc()

    stdout_text, out_trunc = truncate_utf8(stdout_buf.getvalue(), MAX_OUTPUT_BYTES)
    stderr_text, err_trunc = truncate_utf8(stderr_buf.getvalue(), MAX_OUTPUT_BYTES)
    truncated = out_trunc or err_trunc

    if result_repr is not None:
        result_repr, res_trunc = truncate_utf8(result_repr, MAX_OUTPUT_BYTES)
        truncated = truncated or res_trunc
    if error_text is not None:
        error_text, exc_trunc = truncate_utf8(error_text, MAX_OUTPUT_BYTES)
        truncated = truncated or exc_trunc

    return ok, stdout_text, stderr_text, result_repr, error_text, truncated


def main() -> int:
    real_stdout = sys.stdout
    real_stdin = sys.stdin

    init_line = real_stdin.readline()
    if not init_line:
        return 1
    try:
        init = json.loads(init_line)
    except Exception:
        return 1
    if init.get("type") != "init":
        return 1

    host = str(init["host"])
    port = int(init["port"])
    token = str(init["token"])
    call_fn = _make_bridge_caller(host, port, token)
    tools_proxy = _ToolsProxy(call_fn)
    namespace = _new_namespace(tools_proxy)

    def _send(payload: dict) -> None:
        real_stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        real_stdout.flush()

    _send({"type": "ready", "pid": os.getpid()})

    while True:
        raw_line = real_stdin.readline()
        if not raw_line:
            break
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        req_id = None
        try:
            req = json.loads(raw_line)
            req_id = req.get("id")
            if req.get("type") == "shutdown":
                _send({"id": req_id, "ok": True})
                break
            if req.get("reset"):
                namespace = _new_namespace(tools_proxy)
            code = req.get("code", "")
            if not isinstance(code, str):
                raise ValueError("Request 'code' must be a string")
            ok, stdout_text, stderr_text, result_repr, error_text, truncated = _execute_code(code, namespace)
            _send(
                {
                    "id": req_id,
                    "ok": ok,
                    "stdout": stdout_text,
                    "stderr": stderr_text,
                    "result": result_repr,
                    "error": error_text,
                    "truncated": truncated,
                }
            )
        except Exception:
            _send(
                {
                    "id": req_id,
                    "ok": False,
                    "stdout": "",
                    "stderr": "",
                    "result": None,
                    "error": traceback.format_exc(),
                    "truncated": False,
                }
            )

    return 0


if __name__ == "__main__":
    sys.exit(main())
`;
