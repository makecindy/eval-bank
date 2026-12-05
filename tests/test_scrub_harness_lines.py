import collections
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/scrub-real-cshare-corpus.py'
spec = importlib.util.spec_from_file_location('scrub_real_cshare_corpus', SCRIPT)
scrub = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scrub)


class TaggingSurrogate:
    def line(self, text):
        return f'<{len(text)}>'


SKILL_LISTING = '\n'.join([
    'The following skills are available:',
    '',
    '- run',
    '- dataviz: charts',
    '# Memory',
    '- prefers concise answers for status reports',
])


class HarnessLineTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.raw = Path(temp.name)
        tdir = self.raw / 'b001/files/transcripts/claude'
        tdir.mkdir(parents=True)
        records = [
            {'type': 'attachment', 'attachment': {'type': 'skill_listing', 'content': SKILL_LISTING}},
            {'type': 'api-request-shape', 'shape': {
                'system': [{'type': 'text', 'text': 'You are a coding agent working in a terminal.'}],
                'tools': [{'name': 'Bash', 'description': 'Run a shell command.',
                           'input_schema': {'type': 'object', 'properties': {'effort': {'enum': ['low', 'high']}}}}],
            }},
        ]
        (tdir / 's.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in records), encoding='utf-8')
        self.harness = scrub.collect_harness_lines(str(self.raw), set())
        self.stats = collections.Counter()

    def replace(self, value):
        return scrub.scrub_value(value, self.harness, TaggingSurrogate(), self.stats)

    def test_every_non_empty_line_of_an_injected_block_is_replaced(self):
        out = self.replace({'content': SKILL_LISTING})['content'].split('\n')
        self.assertEqual(out, ['<35>', '', '<5>', '<17>', '<8>', '<44>'])

    def test_long_harness_lines_are_replaced_wherever_they_appear(self):
        text = 'Quoted back:\n- prefers concise answers for status reports\n- run'
        out = self.replace(text).split('\n')
        self.assertEqual(out, ['Quoted back:', '<44>', '- run'])
        self.assertEqual(self.replace('You are a coding agent working in a terminal.'), '<45>')

    def test_short_standalone_values_keep_the_record_structure(self):
        # Schema keywords, enum values and tool names are harness strings too, but rewriting
        # every `object` or `high` in the corpus would corrupt ordinary records.
        record = {'type': 'object', 'effort': 'high', 'tool': 'Bash', 'kind': 'skill_listing'}
        self.assertEqual(self.replace(record), record)


if __name__ == '__main__':
    unittest.main()
