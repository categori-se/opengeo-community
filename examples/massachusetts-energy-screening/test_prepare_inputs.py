import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("prepare_inputs", Path(__file__).with_name("prepare_inputs.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InputChecks(unittest.TestCase):
    def test_sparse_ooxml_reader_preserves_columns_and_inline_strings(self):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            archive.writestr("xl/sharedStrings.xml", '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Plant Code</t></si><si><t>Longitude</t></si></sst>')
            archive.writestr("xl/worksheets/sheet1.xml", '''<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>Title</t></is></c></row>
            <row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2" t="s"><v>1</v></c><c r="D2" t="inlineStr"><is><t>Name</t></is></c></row>
            <row r="3"><c r="A3"><v>1605</v></c><c r="D3" t="inlineStr"><is><t>Invented test plant</t></is></c></row>
            </sheetData></worksheet>''')
        self.assertEqual(list(module.sheet_rows(stream.getvalue())), [{"Plant Code": "1605", "Longitude": "", "Name": "Invented test plant"}])

    def test_changed_bytes_and_existing_cache_are_never_silently_accepted(self):
        with self.assertRaises(ValueError):
            module.checked(b"changed", module.digest(b"original"), "input")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.json"
            module.put(path, b"original")
            module.put(path, b"original")
            with self.assertRaises(ValueError):
                module.put(path, b"changed")
            self.assertEqual(path.read_bytes(), b"original")


if __name__ == "__main__":
    unittest.main()
