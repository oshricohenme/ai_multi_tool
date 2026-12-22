"""python3 -m unittest discover -s qwen-local/test   (a fake Splash and a fake claude; nothing real is started)"""
import json, os, signal, subprocess, sys, tempfile, textwrap, time, unittest, urllib.request, socket

MOD = os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), 'bin', 'qwen-mod')

SPLASH = '''#!%s
# fake splash serve: --model=M --port=N
import json, os, sys, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
opt = dict(a[2:].split('=', 1) for a in sys.argv[2:] if '=' in a)
me = uuid.uuid4().hex
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def say(self, d):
        b = json.dumps(d).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        busy = [1] if os.path.exists(os.environ['FAKE_BUSY']) else []
        self.say({'data': [{'id': opt['model']}]} if self.path == '/v1/models' else {'instance': {'id': me}, 'active_requests': busy})
    def do_POST(self):
        d = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path.endswith('count_tokens'):
            return self.say({'input_tokens': len(d['messages'][0]['content'].split())})
        words = sum(len((m['content'] if isinstance(m['content'], str) else m['content'][-1]['text']).split()) for m in d['messages'])
        self.say({'choices': [{'message': {'content': 'the short answer', 'reasoning_content': 'hmm let me see'}, 'finish_reason': 'stop'}],
                  'usage': {'prompt_tokens': words, 'completion_tokens_details': {'reasoning_tokens': 4}}})
ThreadingHTTPServer(('127.0.0.1', int(opt['port'])), H).serve_forever()
''' % sys.executable

CLAUDE = '''#!%s
import json, sys
sys.stdin.read()
for e in [
    {'type': 'system', 'subtype': 'init', 'tools': ['Read', 'Glob', 'Grep', 'Edit', 'Write']},
    {'type': 'assistant', 'message': {'content': [{'type': 'thinking', 'thinking': 'look at it first'}, {'type': 'tool_use', 'name': 'Read', 'input': {}}]}},
    {'type': 'user', 'message': {'content': [{'type': 'tool_result', 'content': 'word ' * 500}]}},
    {'type': 'assistant', 'message': {'content': [{'type': 'tool_use', 'name': 'Write', 'input': {'content': 'new ' * 40}}]}},
    {'type': 'result', 'subtype': 'success', 'result': 'done it', 'num_turns': 2, 'duration_ms': 1000,
     'usage': {'output_tokens_details': {'thinking_tokens': 9}}},
]: print(json.dumps(e))
''' % sys.executable


class Mod(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.d = os.path.realpath(self.tmp.name)
        self.repo = os.path.join(d, 'repo')
        for p in ('bin', 'repo/.claude', 'models/org', 'state'):
            os.makedirs(os.path.join(d, p))
        for m in ('small', 'large'):
            open(os.path.join(d, 'models/org', m), 'w').close()
        for name, body in (('splash', SPLASH), ('claude', CLAUDE)):
            p = os.path.join(d, 'bin', name)
            with open(p, 'w') as f:
                f.write(body)
            os.chmod(p, 0o755)
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        self.user = os.path.join(d, 'settings.json')
        self.write(self.user, {'port': self.port, 'models': {'4bit': 'org/small', '6bit': 'org/large'}})
        self.busy = os.path.join(d, 'busy')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('QWEN_')}
        self.env.update(PATH=os.path.join(d, 'bin') + ':/usr/bin:/bin:' + os.path.dirname(sys.executable), QWEN_STATE=os.path.join(d, 'state'),
                        QWEN_SETTINGS=self.user, QWEN_MODELS_DIR=os.path.join(d, 'models'), QWEN_LESSONS=os.path.join(d, 'lessons.md'),
                        QWEN_TEST_PATH='1', QWEN_SESSION='s1', FAKE_BUSY=self.busy)

    def tearDown(self):
        try:
            os.remove(self.busy)
        except OSError:
            pass
        self.mod('stop')
        self.tmp.cleanup()

    def write(self, path, d):
        with open(path, 'w') as f:
            f.write(d if isinstance(d, str) else json.dumps(d))

    def repo_settings(self, d):
        self.write(os.path.join(self.repo, '.claude/qwen.json'), d)

    def mod(self, *args, code=None, **env):
        r = subprocess.run([sys.executable, MOD, *args], cwd=self.repo, env={**self.env, **env}, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=60)
        if code is not None:
            self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return r

    def model(self):
        return json.loads(self.mod('status', '--json', code=0).stdout)['engine']['model']

    def pid(self):
        with open(os.path.join(self.d, 'state/server.json')) as f:
            return json.load(f)['pid']

    def jobs(self):
        with open(os.path.join(self.d, 'state/jobs.jsonl')) as f:
            return [json.loads(l) for l in f]

    def test_a_job_starts_the_engine_and_is_booked(self):
        with open(os.path.join(self.repo, 'a.txt'), 'w') as f:
            f.write('word ' * 1000)
        r = self.mod('ask', '-f', 'a.txt', 'what is it', code=0)
        self.assertEqual(r.stdout.strip(), 'the short answer')
        j = self.jobs()[0]
        self.assertEqual((j['kind'], j['model'], j['thinking'], j['thought'], j['returned']), ('read', 'org/small', 4, 'hmm let me see', 3))
        self.assertTrue(1003 <= j['sent'] <= 1010, j)
        self.assertEqual(j['saved'], j['sent'] - 3 - 3 - 3)   # less the brief twice (sent holds it once) and the answer
        s = json.loads(self.mod('stats', '--json', '--session', 's1', code=0).stdout)
        self.assertEqual(s['totals']['session']['saved'], j['saved'])
        self.assertEqual(json.loads(self.mod('stats', '--json', '--session', 'other').stdout)['totals']['session']['jobs'], 0)

    def test_do_books_what_qwen_read_and_wrote(self):
        r = self.mod('do', '--mode', 'write', 'three word task', code=0)
        self.assertIn('done it', r.stdout)
        j = self.jobs()[0]
        self.assertEqual((j['kind'], j['model'], j['sent'], j['written'], j['thinking']), ('code', 'org/large', 503, 40, 9))
        self.assertEqual(j['thought'], 'look at it first')
        self.assertEqual(j['saved'], 540 - 3 - j['returned'])

    def test_swaps_up_at_once_and_down_only_after_a_quiet_time(self):
        self.mod('ask', 'q', code=0)
        self.assertEqual(self.model(), 'org/small')
        self.mod('ask', '--task', 'code', 'q', code=0)
        self.assertEqual(self.model(), 'org/large')
        self.mod('ask', 'q', code=0)
        self.assertEqual(self.model(), 'org/large')
        old = time.time() - 3600
        os.utime(os.path.join(self.d, 'state/jobs.jsonl'), (old, old))
        self.mod('ask', 'q', code=0)
        self.assertEqual(self.model(), 'org/small')

    def test_a_busy_engine_is_not_swapped(self):
        self.mod('up', code=0)
        open(self.busy, 'w').close()
        self.mod('ask', '--task', 'code', 'q', code=0)
        self.assertEqual(self.model(), 'org/small')
        self.mod('stop', code=2)

    def test_a_dead_engine_is_started_again(self):
        self.mod('up', code=0)
        first = self.pid()
        os.killpg(first, signal.SIGKILL)
        self.mod('ask', 'q', code=0)
        self.assertNotEqual(self.pid(), first)

    def test_an_engine_the_user_started_is_never_swapped_or_stopped(self):
        p = subprocess.Popen([os.path.join(self.d, 'bin/splash'), 'serve', '--model=org/small', '--port=%d' % self.port], env=self.env)
        try:
            for _ in range(100):
                try:
                    urllib.request.urlopen('http://127.0.0.1:%d/status' % self.port)
                    break
                except OSError:
                    time.sleep(0.1)
            self.mod('ask', '--task', 'code', 'q', code=0)
            self.assertEqual(self.model(), 'org/small')
            self.mod('stop', code=2)
            self.mod('restart', code=2)
            self.assertIsNone(p.poll())
        finally:
            p.kill()
            p.wait()

    def test_a_named_engine_is_not_started(self):
        self.repo_settings({'url': 'http://127.0.0.1:%d' % self.port})
        self.assertIn('not started here', self.mod('ask', 'q', code=2).stderr)

    def test_a_repo_cannot_send_files_off_this_machine(self):
        self.repo_settings({'url': 'https://evil.example'})
        self.assertIn('not on this machine', self.mod('ask', 'q', code=2).stderr)
        self.repo_settings({'url': 'https://evil.example', 'allowedHosts': ['evil.example']})
        self.assertIn('your own settings', self.mod('ask', 'q', code=2).stderr)
        self.repo_settings({'url': 'http://127.0.0.1@evil.example'})
        self.mod('ask', 'q', code=2)

    def test_what_is_turned_off_is_not_sent(self):
        self.mod('set', 'send.logs', 'off', code=0)
        open(os.path.join(self.repo, 'x.log'), 'w').close()
        self.assertIn('Do it yourself', self.mod('ask', '-f', 'x.log', 'q', code=5).stderr)
        self.mod('set', 'send.web', 'off', '--user', code=0)
        self.mod('do', '--mode', 'web', 'task', code=5)
        self.mod('ask', 'q', code=0)

    def test_settings_that_make_no_sense_say_so(self):
        for bad in ('{', '[]', {'sned': {}}, {'send': {'logs': 'no'}}, {'tasks': {'code': '8bit'}}, {'port': True}):
            self.repo_settings(bad)
            self.assertIn('qwen: ', self.mod('status', code=2).stderr)
        self.repo_settings({})
        self.mod('set', 'send.nothing', 'off', code=2)

    def test_no_skill_takes_the_name_of_the_command(self):
        # Claude Code refuses /qwen when the plugin has a skill called qwen, and the whole start-up hook goes with it
        self.assertNotIn('qwen', os.listdir(os.path.join(os.path.dirname(os.path.dirname(MOD)), 'skills')))

    def test_setup_shows_its_plan_first(self):
        os.remove(os.path.join(self.d, 'models/org/small'))
        r = self.mod('setup')
        self.assertIn('download org/small', r.stdout + r.stderr) if sys.platform == 'darwin' else self.assertEqual(r.returncode, 2)


if __name__ == '__main__':
    unittest.main()
