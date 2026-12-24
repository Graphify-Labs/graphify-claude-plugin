
# Graphify

Search indexed code, trace dependencies, assess change impact, and retrieve
repository memory through Graphify's authenticated MCP server.

This plugin connects Claude Code to hosted Graphify over a remote MCP server,
and adds a skill that tells Claude when to use those tools.

The plugin does not install a local server or a credential. Sign in happens in
your browser. It includes one optional hook that is **off by default** and does
nothing until you turn it on; see [Prompt context (optional hook)](#prompt-context-optional-hook).

The Graphify CLI is the separate local engine you run on your own machine. This
plugin does not include it.

A Graphify account and at least one indexed repository are required. Hosted use
is covered by the [terms](https://graphify.com/terms). This repository is
[Apache 2.0](LICENSE).

## Install

In Claude Code:

```
/plugin marketplace add Graphify-Labs/graphify-claude-plugin
/plugin install graphify@graphify
```

The same steps from a shell:

```bash
claude plugin marketplace add Graphify-Labs/graphify-claude-plugin
claude plugin install graphify@graphify
```

Reload plugins if the new skill does not appear yet. The skill is `/graphify:graphify`.

Opening this repository in Claude Code also offers the root `.mcp.json` as a
project server, because that file is the plugin connection. Approve the plugin
server. Installing the plugin into a different project does not add that extra
project server.

Graphify already has a live [Claude connector](https://claude.com/marketplace/connectors/graphify).
This repository is the Claude Code plugin only.

## Sign in

1. Sign in at [app.graphify.com](https://app.graphify.com), connect a repository you are allowed to use, and wait until indexing finishes.
2. Install the plugin as above.
3. When Claude Code asks you to sign in to Graphify, finish the browser prompt and return. Nothing needs to be pasted into this repo; sign-in happens in the browser. You may need to sign in again when a session expires.

Name the repository you want as `owner/name`, or ask Claude to list your Graphify repositories if you do not know it. Confirm before it changes workspace. `set_workspace` can change the workspace selected for later sessions.

For example: "Using Graphify, find where authentication is implemented in `my-repository` and cite the files." Other useful requests are "Who calls this symbol?" and "Which linked tests should I look at before changing this function?"

## What it can do

The connected server is the authority for tool names, inputs, and approval annotations. Before calling a tool, check that it exists on the connected server. This list is the tool set the hosted Graphify connector exposed for this plugin version. Availability can still depend on your account and workspace.

| Tools | What they do |
| --- | --- |
| `list_workspaces`, `list_repositories` | Show workspaces and the indexed repositories and Google Drive folders you can query. |
| `set_workspace` | Select the active workspace. This also updates the account default. |
| `query_graph`, `graphify_find`, `graphify_node`, `graphify_rank_files` | Search indexed code and inspect symbols. |
| `search`, `fetch` | Find symbols by name, then read one symbol's body. |
| `graphify_callers`, `graphify_trace` | Follow call relationships. |
| `graphify_file_neighbors`, `graphify_imports_exports` | Show file dependencies. |
| `graphify_impact`, `graphify_tests_for` | Explore potential change impact and linked tests. They do not run tests. |
| `graphify_patterns`, `graph_stats`, `graphify_help` | Find reusable code, summarise the index, and get setup or plan help, when the server exposes them. |
| `recall` | Retrieve saved repository context. |
| `remember` | Save a repository note when you ask. The result may need review. |

Symbol lookup can return a semantic suggestion when the exact name is missing. Treat that as a suggestion and check the file. An empty caller list means the index returned no callers. It is not proof that a function is unused.

Results describe the indexed snapshot, not necessarily the branch you have open. Read the local files before changing them. The graph does not prove runtime behavior or complete test coverage.

## Prompt context (optional hook)

The plugin includes one hook, a `UserPromptSubmit` hook. **It is off by default.**
Until you turn it on it reads nothing, runs no git command and sends nothing.

### What it does when on

When a prompt you send names code identifiers (a backticked name, or a name
written like `pkg.Name`, `snake_case`, `camelCase` or `PascalCase`), the hook
looks up to four of them in Graphify's index of the repository you have open,
using the `graphify_explore` tool, and attaches the result to your prompt in a
`<graphify-context>` block. The block holds facts read from the index: where
each definition is, its callers and other references, the types that implement
it or that it implements, part of its source with line numbers, and which commit
the index was built from compared with your checkout's `HEAD`. It contains no
instructions to Claude. When nothing resolves, nothing is attached.

Example text is left out of the lookup ("for example `foo.Store`"), and so are
test files and test names. File paths and package directories named in the
prompt are used to put matching definitions first.

How much is attached depends on the size of the repository, counted as the
files git tracks in your checkout:

| Tracked files | Names looked up | What is attached |
| --- | --- | --- |
| up to 400 | 2 | One line per definition, with how many callers, references and implementers it has |
| 401 to 4,999 | 3 | Up to 20 source lines, 10 callers and references, 20 implementers |
| 5,000 or more | 4 | Up to 40 source lines, 20 callers and references, 100 implementers grouped by directory |

The attachment is capped at 1,500, 6,000 and 10,000 characters for the three sizes.

### Turn it on

You need Node.js 18 or later on your `PATH`, and a Graphify workspace API token
for MCP (it starts with `gfy_mcp_`). A workspace owner or admin creates these
tokens in the workspace settings at [app.graphify.com](https://app.graphify.com).
The token is scoped to the workspace it was created in. The hook uses it only
for the read-only `graphify_explore` lookup, so a read-only token is enough.

Add both settings to the `env` block of a Claude Code settings file, then
restart Claude Code. Use `~/.claude/settings.json` for every project, or
`.claude/settings.local.json` in one project. Do not put the token in a settings
file you commit.

```json
{
  "env": {
    "GRAPHIFY_PROMPT_CONTEXT": "1",
    "GRAPHIFY_API_TOKEN": "gfy_mcp_your_token"
  }
}
```

Setting the same two variables in your shell before starting Claude Code also
works. A token on its own does not turn the hook on.

### Turn it off

Remove `GRAPHIFY_PROMPT_CONTEXT`, or set it to `0`, and restart Claude Code. To
turn it off in one project only, set `"GRAPHIFY_PROMPT_CONTEXT": "0"` in that
project's `.claude/settings.local.json`. Disabling or uninstalling the plugin
also removes the hook. Claude Code's `/hooks` menu lists it while the plugin is
installed.

### What it sends

Only when it is on, and only for a prompt that names at least one identifier, the
hook sends one `graphify_explore` request to `https://api.graphify.com/mcp` with:

- up to four identifiers taken from the prompt,
- up to four repository-relative file paths named in the prompt,
- the repository's `owner/name`, read from the checkout's `origin` remote,
- your token, in the `Authorization` header.

It does not send the text of your prompt, file contents, paths outside the
repository, test file names, or strings that look like credentials (API keys,
access tokens, long hexadecimal values). On your machine it reads the
checkout's top-level folder, `HEAD` commit, `origin` URL and the number of
tracked files (from the header of git's index file). It writes nothing to disk.
Graphify processes the request under the [privacy policy](https://graphify.com/privacy),
like any other request to its MCP server.

### When it attaches nothing

The hook never blocks or changes your prompt. It ends quietly, with nothing
attached, when it is off, when no token is set, outside a git checkout, when the
checkout has no `origin` remote Graphify could index, when you are offline, when
Graphify takes longer than the time limit (2.5 seconds by default), when the
token is invalid or revoked, when the repository is not indexed in the token's
workspace, or when the connected server does not offer `graphify_explore` yet.
While it waits, your prompt waits too, for at most the time limit.

### Optional settings

| Variable | Default | Effect |
| --- | --- | --- |
| `GRAPHIFY_PROMPT_CONTEXT_TIMEOUT_MS` | `2500` | Time limit in milliseconds, from 300 to 8000 |
| `GRAPHIFY_REPOSITORY` | from `origin` | The repository to look in, as `owner/name`, when the remote names another one |
| `GRAPHIFY_MCP_URL` | `https://api.graphify.com/mcp` | Another Graphify MCP endpoint. Must use https |
| `GRAPHIFY_PROMPT_CONTEXT_DEBUG` | off | `1` writes why nothing was attached to the hook's error output |

## Privacy and data

Tool arguments are sent to Graphify at `https://api.graphify.com/mcp` under the permissions of the account you signed in with. Code and notes returned by the server become available to Claude Code. Do not put secrets into questions.

`remember` stores a note in your Graphify workspace and may leave it waiting for review. `set_workspace` changes which workspace is selected. When trail capture is enabled for a workspace, `query_graph`, `graphify_trace`, `graphify_find`, and `graphify_rank_files` may save query context as repository memory; `recall` may record a memory gap. Follow the live tool annotations and Claude Code's approval prompts.

The optional prompt context hook is off by default. When you turn it on, it
sends identifiers and file paths named in your prompts, never the prompt text;
see [What it sends](#what-it-sends).

Processing and retention are described in the [privacy policy](https://graphify.com/privacy). The Apache 2.0 license on this repository does not grant access to the hosted service.

## Support

- [Graphify](https://graphify.com) · [Documentation](https://docs.graphify.com/integrations/claude-code)
- [Contact](https://graphify.com/contact) · [safi@graphify.com](mailto:safi@graphify.com)
- [Plugin issues](https://github.com/Graphify-Labs/graphify-claude-plugin/issues)

## License

Apache License 2.0. See [LICENSE](LICENSE).
