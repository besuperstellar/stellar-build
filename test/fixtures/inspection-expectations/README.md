# Inspection expectation fixtures

`valid.json` uses every field of an expectation file. `invalid.json` breaks a rule with each field it uses: a
plugin class that isn't a string, a class name with dots, a forbidden library with a folder, a page size of 0, and
the unknown key `permission`.
