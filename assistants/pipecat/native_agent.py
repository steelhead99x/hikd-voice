"""Loopback-only Pipecat completion worker for the paired phone assistants."""

import asyncio
import hmac
import json
import os
import sys

from loguru import logger
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed
from pipecat.adapters.schemas.function_schema import FunctionSchema
from pipecat.adapters.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import LLMContextFrame, LLMFullResponseEndFrame, LLMTextFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineTask
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.frame_processor import FrameProcessor
from pipecat.services.openai.llm import OpenAILLMService

logger.remove()
logger.add(sys.stderr, level="ERROR", filter=lambda record: not record["name"].startswith("pipecat"))


class PhoneLLM(OpenAILLMService):
    def __init__(self, **settings):
        super().__init__(**settings)
        self.calls = []

    async def run_function_calls(self, function_calls):
        # The phone service owns caller confirmation and credentials for writes.
        self.calls.extend(
            {"id": call.tool_call_id, "name": call.function_name, "arguments": call.arguments}
            for call in function_calls
        )


class SocketOutput(FrameProcessor):
    def __init__(self, socket, complete):
        super().__init__()
        self.socket = socket
        self.complete = complete

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMTextFrame):
            await self.socket.send(json.dumps({"type": "text", "text": frame.text}))
        elif isinstance(frame, LLMFullResponseEndFrame):
            self.complete.set()
        await self.push_frame(frame, direction)


async def run_step(socket, request, base_url, model, api_key):
    schemas = [
        FunctionSchema(tool["name"], tool["description"], tool["schema"].get("properties", {}), tool["schema"].get("required", []))
        for tool in request.get("tools", [])
    ]
    completion = asyncio.Event()
    errors = []
    reasoning = os.environ.get("LLM_REASONING_EFFORT")
    llm = PhoneLLM(
        base_url=base_url,
        api_key=api_key,
        settings=OpenAILLMService.Settings(
            model=model,
            max_tokens=max(1, min(1536, int(request["maxTokens"]))),
            temperature=float(request["temperature"]),
            extra={"reasoning_effort": reasoning} if reasoning else {},
        ),
    )
    context = LLMContext(messages=request["messages"], tools=ToolsSchema(standard_tools=schemas))
    if request.get("forcedTool"):
        context.set_tool_choice({"type": "function", "function": {"name": request["forcedTool"]}})
    task = PipelineTask(Pipeline([llm, SocketOutput(socket, completion)]), enable_rtvi=False)

    @task.event_handler("on_pipeline_error")
    async def on_error(_, frame):
        errors.append(True)
        completion.set()

    runner = PipelineRunner(handle_sigint=False, handle_sigterm=False)
    running = asyncio.create_task(runner.run(task))
    finished = asyncio.create_task(completion.wait())
    closed = asyncio.create_task(socket.wait_closed())
    try:
        await task.queue_frame(LLMContextFrame(context))
        await asyncio.wait({running, finished, closed}, timeout=40, return_when=asyncio.FIRST_COMPLETED)
        if not closed.done():
            if errors or not completion.is_set():
                await socket.send('{"type":"error"}')
            else:
                await socket.send(json.dumps({"type": "done", "calls": llm.calls}))
                print(json.dumps({"event": "pipecat_turn_completed", "tools": len(llm.calls)}), flush=True)
    finally:
        finished.cancel()
        closed.cancel()
        await task.cancel()
        await asyncio.gather(running, finished, closed, return_exceptions=True)
        await llm._client.close()


async def main():
    base_url = os.environ["LLM_BASE_URL"]
    model = os.environ["LLM_MODEL"]
    api_key = os.environ.get("LLM_API_KEY") or "local"
    token = os.environ.get("PIPECAT_AGENT_TOKEN")
    if not token:
        with open(os.environ["PIPECAT_AGENT_TOKEN_FILE"], encoding="utf-8") as file:
            token = file.read().strip()
    if len(token) < 32:
        raise ValueError("Pipecat worker requires a strong credential")

    async def authorize(socket, request):
        if request.path != "/agent":
            return socket.respond(404, "Not found")
        if not hmac.compare_digest(request.headers.get("Authorization", ""), "Bearer " + token):
            return socket.respond(401, "Unauthorized")

    async def handle(socket):
        try:
            request = json.loads(await asyncio.wait_for(socket.recv(), 3))
            if request.get("model") != model:
                await socket.send('{"type":"error"}')
                return
            await run_step(socket, request, base_url, model, api_key)
        except ConnectionClosed:
            return
        except Exception as error:
            print(json.dumps({"event": "pipecat_turn_failed", "kind": type(error).__name__}), flush=True)
            try:
                await socket.send('{"type":"error"}')
            except ConnectionClosed:
                pass

    port = int(os.environ.get("PIPECAT_AGENT_PORT", "17865"))
    async with serve(handle, "127.0.0.1", port, process_request=authorize, max_size=256 * 1024):
        print(json.dumps({"event": "native_pipecat_ready", "port": port}), flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
