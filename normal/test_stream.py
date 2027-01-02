"""Run with python3 normal/test_stream.py, optionally setting ALPM_TEST_PTY."""
import asyncio
import json
import os
import pty
import statistics
import struct
import termios
import time
import tty
import unittest
import fcntl
import agent


class Channel:
    def __init__(self):
        self.tx = asyncio.Queue()
        self.rx = asyncio.Queue()

    async def send(self, msg):
        await self.tx.put(msg)

    async def __aiter__(self):
        while True:
            yield await self.rx.get()


class TestStream(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, helper=None):
        master, slave = pty.openpty()
        tty.setraw(slave)
        bridge = None
        if helper:
            bridge = await asyncio.create_subprocess_exec(
                helper, str(master), pass_fds=(master,),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        else:
            os.set_blocking(master, False)
        ws = Channel()
        task = asyncio.create_task(agent.pump_terminal(ws, master, bridge))
        try:
            self.assertTrue(json.loads(await ws.tx.get())["ready"])
            await ws.rx.put('{"cols":121,"rows":37}')
            await ws.rx.put('{"ping":9}')
            self.assertEqual(json.loads(await ws.tx.get()), {"pong":9})
            self.assertEqual(struct.unpack("HHHH",fcntl.ioctl(slave,termios.TIOCGWINSZ,bytes(8)))[:2], (37,121))
            def transfer(data):
                while data:
                    data = data[os.write(slave,data):]
            def read(count):
                out = bytearray()
                while len(out) < count:
                    out.extend(os.read(slave,count-len(out)))
                return bytes(out)
            bulk = bytes(range(256))*2048
            for start in range(0,len(bulk),16384):
                await ws.rx.put(bulk[start:start+16384])
            self.assertEqual(await asyncio.to_thread(read,len(bulk)), bulk)
            writer = asyncio.create_task(asyncio.to_thread(transfer,bulk))
            out = bytearray()
            while len(out) < 262144:
                out.extend(await ws.tx.get())
            await asyncio.sleep(.01)
            self.assertTrue(ws.tx.empty())
            await ws.rx.put('{"ack":262144}')
            while len(out) < len(bulk):
                out.extend(await ws.tx.get())
            await writer
            self.assertEqual(out,bulk)
            await ws.rx.put('{"ack":262144}')
            latencies = []
            for _ in range(50):
                start = time.perf_counter_ns()
                os.write(slave,b'x')
                self.assertEqual(await ws.tx.get(),b'x')
                latencies.append((time.perf_counter_ns()-start)/1e6)
            print("Local PTY output to memory (ms)",helper or "Python",
                  "median %.3f p95 %.3f"%(statistics.median(latencies),sorted(latencies)[47]))
        finally:
            task.cancel()
            await asyncio.gather(task,return_exceptions=True)
            if bridge:
                bridge.kill()
                await bridge.communicate()
            os.close(slave)
            os.close(master)

    async def test_stream(self):
        asyncio.get_running_loop().set_debug(False)
        await asyncio.wait_for(self.exercise(),10)
        if os.getenv("ALPM_TEST_PTY"):
            await asyncio.wait_for(self.exercise(os.environ["ALPM_TEST_PTY"]),10)


if __name__ == "__main__":
    unittest.main()
