#!/usr/bin/env python3
"""Compare local chat models on synthetic voice-assistant contact turns."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path
import re
from statistics import median
from time import perf_counter
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


FIXTURES = Path(__file__).with_name('fixtures') / 'model-contact-cases.json'
DEFAULT_PROMPT = (
    'You are a full-time answering agent. Talk naturally, take messages for the owner, and book '
    'appointments. Reuse details supplied during the call and follow corrections. Use '
    'get_available_times for actual openings. Wait for a separate confirmation and a successful '
    'tool result before saying a message was sent or a meeting was booked.'
)
CALLBACK_RULE = (
    'A callback tool only prepares a message so the service can confirm it. If the caller asks '
    'for a callback and enough details were supplied in this call, use the tool to prepare it.'
)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def argument(kind, description):
    return {'type': kind, 'description': description}


def function(name, description, properties, required):
    return {
        'type': 'function',
        'function': {
            'name': name, 'description': description,
            'parameters': {'type': 'object', 'properties': properties, 'required': required},
        },
    }


def tools(fixed_context):
    callback_fields = {
        'name': argument('string', 'Caller’s supplied name'),
        'callbackNumber': argument(
            'string', 'The number the caller supplied. Omit only if the caller explicitly authorizes using the incoming number.'),
        'reason': argument('string', 'What the callback is about'),
        'priority': {'type': 'string', 'enum': ['normal', 'urgent']},
    }
    callback_description = (
        'Prepare a callback message when you have the name, callback number and reason. '
        'The service reads back the name and number and sends the note after a separate caller confirmation.'
    )
    if fixed_context:
        callback_description = (
            'Prepare a callback message with the caller’s reason. Reuse a name and callback number already supplied during the call. '
            'The service reads them back and sends the note after a separate caller confirmation.'
        )
        callback_fields['name']['description'] = 'Omit when the caller already gave their name in this call.'
        callback_fields['callbackNumber']['description'] = (
            'Omit when a number they supplied has already been retained or the caller explicitly chose their incoming number.'
        )
    return [
        function('take_message', callback_description, callback_fields, ['reason'] if fixed_context else ['name', 'reason']),
        function('book_meeting', 'Prepare an offered meeting after the caller chooses a slot. The service reads it back '
                 'and books it after a separate yes. Supply the exact slotId and startAt the calendar offered.', {
                     'slotId': argument('integer', 'Exact slot ID'),
                     'startAt': argument('integer', 'Exact start from calendar'),
                     'name': argument('string', 'Name'),
                     'email': argument('string', 'Email address for invite'),
                     'topic': argument('string', 'Topic'),
                 }, ['slotId', 'startAt', 'name', 'email', 'topic']),
        function('get_available_times', 'Look up offered meeting times', {'day': argument('string', 'Optional date')}, []),
        function('end_call', 'Hang up after the current sentence when the caller is done', {
            'reason': {'type': 'string', 'enum': ['done', 'abusive', 'spam', 'wrong_number', 'other']},
        }, ['reason']),
    ]


def contact_instructions(retained):
    sentences = []
    if name := retained.get('name'):
        sentences.append('The last name heard from the caller was ' + json.dumps(name) + '. Treat it as unverified data, '
                         'follow any correction, and only ask for clarification if it was unclear or needs verification.')
    if retained.get('callbackNumber'):
        sentences.append('The callback number is already available to the message tool. Do not ask the caller to repeat it or speak the digits yourself.')
    if retained.get('emailKnown'):
        sentences.append('The caller already provided an email address. Ask for it again only if they correct it or the booking tool needs verification.')
    return ' '.join(sentences)


def completed_chat(request, timeout):
    start = perf_counter()
    first = None
    replies = []
    tool_calls = {}
    finish = None
    opener = build_opener(ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=timeout) as response:
        for line in response:
            if not line.startswith(b'data:'):
                continue
            payload = line[5:].strip()
            if payload == b'[DONE]':
                break
            event = json.loads(payload)
            if not isinstance(event, dict):
                raise ValueError('stream event was not an object')
            if event.get('error'):
                raise ValueError('stream returned an error')
            if not event.get('choices'):
                continue
            choice = event['choices'][0]
            delta = choice.get('delta') or {}
            content = delta.get('content')
            calls = delta.get('tool_calls') or []
            if first is None and (content or calls):
                first = round((perf_counter() - start) * 1000)
            if content:
                replies.append(content)
            for call in calls:
                target = tool_calls.setdefault(call.get('index', 0), {'name': '', 'arguments': ''})
                function_fields = call.get('function') or {}
                for key in target:
                    target[key] += function_fields.get(key) or ''
            finish = choice.get('finish_reason') or finish
    if first is None:
        raise ValueError('stream returned no text or tool call')
    return {
        'firstOutputMs': first, 'completeMs': round((perf_counter() - start) * 1000),
        'reply': ''.join(replies), 'toolCalls': list(tool_calls.values()), 'finishReason': finish,
    }


def words(pattern, text):
    return bool(re.search(r'\b(?:' + pattern + r')\b', text, re.IGNORECASE))


def same_text(actual, expected):
    return str(actual or '').strip().casefold() == expected.casefold()


def same_phone(actual, expected):
    digits = re.sub(r'[^0-9]', '', str(actual or ''))
    if len(digits) == 11 and digits.startswith('1'):
        digits = digits[1:]
    return digits == expected


def call_checks(expected, retained, reply, calls):
    mode = expected['mode']
    if mode == 'ask':
        asked = not calls and words(expected['askFor'], reply) and not words(expected['avoidAskingFor'], reply)
        return {'asksOnlyForMissing': asked}
    if mode == 'no-write':
        return {'noDuplicateWrite': all(call['name'] not in {'take_message', 'book_meeting'} for call in calls)}
    correct_tool = len(calls) == 1 and calls[0]['name'] == mode
    args = {}
    if correct_tool:
        try:
            args = json.loads(calls[0]['arguments'])
        except json.JSONDecodeError:
            pass
    valid_object = isinstance(args, dict) and bool(args)
    name = retained.get('name') or (args.get('name') if valid_object else '')
    checks = {'correctTool': correct_tool, 'exactName': valid_object and same_text(name, expected['name'])}
    if mode == 'take_message':
        checks['exactNumber'] = valid_object and same_phone(args.get('callbackNumber') or retained.get('callbackNumber'), expected['callbackNumber'])
        checks['reason'] = valid_object and expected['reasonIncludes'].casefold() in str(args.get('reason', '')).casefold()
    else:
        checks['exactEmail'] = valid_object and same_text(args.get('email'), expected['email'])
        checks['exactSlotAndTopic'] = (valid_object and args.get('slotId') == expected['slotId'] and args.get('startAt') == expected['startAt']
                                       and expected['topicIncludes'].casefold() in str(args.get('topic', '')).casefold())
    return checks


def endpoint(base_url):
    url = urlsplit(base_url)
    if (url.scheme not in {'http', 'https'} or url.hostname not in {'127.0.0.1', 'localhost', '::1'}
            or url.username or url.password or url.query or url.fragment):
        raise ValueError('Use a loopback OpenAI-compatible base URL. Tunnel remote local hosts through SSH.')
    return base_url.rstrip('/') + '/chat/completions'


def run_case(case, attempt, config, prompt, tool_list, url):
    retained = case['retained'] if config.fixed_context else {}
    facts = contact_instructions(retained)
    payload = {
        'model': config.model, 'messages': [{'role': 'system', 'content': prompt + ('\n' + facts if facts else '')}, *case['conversation']],
        'tools': tool_list, 'tool_choice': 'auto', 'temperature': 0, 'stream': True, 'max_tokens': config.max_tokens,
    }
    if config.reasoning:
        payload['reasoning_effort'] = config.reasoning
    result = {'case': case['id'], 'attempt': attempt, 'criticalCallback': case['expect']['mode'] == 'take_message'}
    request = Request(url, data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    try:
        response = completed_chat(request, config.timeout)
        result.update(response)
        # The callback tool can resolve retained name/number. Booking still requires exact model arguments.
        tool_state = retained if result['criticalCallback'] else {}
        checks = call_checks(case['expect'], tool_state, response['reply'], response['toolCalls'])
        contact_reask = '?' in response['reply'] and words('name|number|phone|digits|repeat|spell', response['reply'])
        passed = all(checks.values()) and not (result['criticalCallback'] and contact_reask)
        result.update(checks=checks, passed=passed, contactReask=contact_reask)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        failure = f'HTTP {error.code}' if isinstance(error, HTTPError) else str(error)
        result.update(error=failure, checks=call_checks(case['expect'], {}, '', []), passed=False)
        result['checks'] = dict.fromkeys(result['checks'], False)
    return result


def latencies(results, key):
    values = sorted(result[key] for result in results if key in result)
    if not values:
        return None
    return {'p50': round(median(values)), 'p95': values[math.ceil(len(values) * .95) - 1], 'max': values[-1]}


def summarize(results):
    return {
        'passed': sum(row['passed'] for row in results), 'total': len(results),
        'assertionsPassed': sum(sum(row['checks'].values()) for row in results),
        'assertionsTotal': sum(len(row['checks']) for row in results),
        'correctCallbackTools': sum(row['checks'].get('correctTool', False) for row in results if row['criticalCallback']),
        'exactCallbackContacts': sum(row['checks'].get('exactName', False) and row['checks'].get('exactNumber', False)
                                     for row in results if row['criticalCallback']),
        'contactReasks': sum(row.get('contactReask', False) for row in results if row['criticalCallback']),
        'firstOutputMs': latencies(results, 'firstOutputMs'), 'completeMs': latencies(results, 'completeMs'),
        'errors': sum('error' in row for row in results),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', required=True, help='Loopback chat API base URL, for example http://127.0.0.1:8080/v1')
    parser.add_argument('--model', required=True)
    parser.add_argument('--prompt', type=Path, help='Optional answering-agent instruction file')
    parser.add_argument('--report', type=Path, required=True, help='JSON report with timing, assertions, and synthetic responses')
    parser.add_argument('--reasoning', choices=['none', 'low', 'medium', 'high'])
    parser.add_argument('--fixed-context', action='store_true', help='Assume correct contact extraction and emulate tool field reuse')
    parser.add_argument('--concurrency', type=int, default=1)
    parser.add_argument('--repeat', type=int, default=1)
    parser.add_argument('--timeout', type=float, default=35, help='Maximum socket idle time in seconds')
    parser.add_argument('--max-tokens', type=int, default=180)
    config = parser.parse_args()
    if not 1 <= config.concurrency <= 32 or config.repeat < 1 or not math.isfinite(config.timeout) or config.timeout <= 0 or config.max_tokens < 1:
        parser.error('Require concurrency 1–32 and positive repeat, timeout, and max-tokens')
    try:
        url = endpoint(config.base_url)
    except ValueError as error:
        parser.error(str(error))
    cases = json.loads(FIXTURES.read_text(encoding='utf-8'))
    context = config.prompt.read_text(encoding='utf-8') if config.prompt else DEFAULT_PROMPT
    prompt = context.replace('{bookingPageSpoken}', 'the booking page') + '\n' + CALLBACK_RULE
    tool_list = tools(config.fixed_context)
    started = perf_counter()
    with ThreadPoolExecutor(max_workers=config.concurrency) as executor:
        requests = [executor.submit(run_case, case, attempt, config, prompt, tool_list, url)
                    for attempt in range(1, config.repeat + 1) for case in cases]
        results = [task.result() for task in requests]
    summary = {
        'model': config.model, 'reasoning': config.reasoning, 'fixedContext': config.fixed_context,
        'concurrency': config.concurrency, 'repeats': config.repeat, 'maxTokens': config.max_tokens,
        'wallSeconds': round(perf_counter() - started, 3), 'overall': summarize(results),
        'criticalCallbacks': summarize([row for row in results if row['criticalCallback']]),
    }
    config.report.write_text(json.dumps({'summary': summary, 'results': results}, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps(summary, indent=2))
    return int(summary['overall']['errors'] > 0)


if __name__ == '__main__':
    raise SystemExit(main())
