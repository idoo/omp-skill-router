# omp-skill-router

This Oh My Pi extension keeps the system prompt small by selecting skills that match your project and task. By default, it includes up to 40 skills. The rest are still available through `/skill-router find <topic>`.

## Install

```sh
mkdir -p ~/.omp/agent/extensions
git clone https://github.com/idoo/omp-skill-router.git ~/.omp/agent/extensions/omp-skill-router
```

Start a new `omp` session and send a prompt. Run `/skill-router` to see the shortlist or `/skill-router explain <name>` to see why a skill was included or skipped.
