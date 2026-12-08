import asyncio
import hmac

# The only published CDP listener requires a per-session server-held capability.
# No request headers, page URLs, browser messages, or credentials are logged.
# The token is a read-only bind-mounted file, not an environment variable, so `docker inspect` never shows it.
with open("/run/secrets/cdp-token", "rb") as secret_file:
    SECRET = secret_file.read().strip().decode()


async def relay(reader, writer):
    while True:
        chunk = await reader.read(65536)
        if not chunk:
            return
        writer.write(chunk)
        await writer.drain()


async def connection(reader, writer):
    upstream = None
    tasks = []
    try:
        header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        if len(header) > 16384:
            raise ValueError("header limit")
        lines = header.split(b"\r\n")
        credentials = [line.partition(b":")[2].strip() for line in lines[1:] if line.lower().startswith(b"authorization:")]
        if len(credentials) != 1 or not hmac.compare_digest(credentials[0], ("Bearer " + SECRET).encode()):
            writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        remote, upstream = await asyncio.open_connection("127.0.0.1", 9222)
        # Strip the capability before forwarding. A connection remains authenticated for WebSocket upgrade.
        sanitized = b"\r\n".join(line for line in lines if not line.lower().startswith(b"authorization:"))
        upstream.write(sanitized)
        await upstream.drain()
        tasks = [asyncio.create_task(relay(reader, upstream)), asyncio.create_task(relay(remote, writer))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except (OSError, ValueError, asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        pass
    finally:
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if upstream:
            upstream.close()
        writer.close()
        try:
            await writer.wait_closed()
        except OSError:
            pass


async def main():
    server = await asyncio.start_server(connection, "0.0.0.0", 9223, limit=16384)
    async with server:
        await server.serve_forever()


asyncio.run(main())
