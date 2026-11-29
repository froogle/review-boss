# Injection

- SQL, NoSQL and LDAP queries are built with bound parameters or a query builder, never by concatenating or interpolating user input.
- Shell commands use an argument vector (`execFile`, `subprocess.run([...])`), never a shell string containing user input. Flag `shell: true`, `os.system`, backticks.
- File paths derived from input are resolved and checked against an allowed root (`..`, absolute paths, symlinks).
- HTML output escapes by default. Flag `dangerouslySetInnerHTML`, `v-html`, `innerHTML`, `|safe` or `raw` on untrusted data.
- `eval`, `new Function`, template rendering of user-supplied templates, and regexes built from input: flag when input reaches them.
