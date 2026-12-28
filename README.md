# one-task

A small page on your own computer. Your AI agent puts there what it needs from you, and you see one card at a time.

![The three example cards: a choice, a link, and something to say](docs/cards.png)

This is a try-out version.

## Start

You need [Node.js](https://nodejs.org) 20.11 or newer. Nothing else gets installed.

```
git clone https://github.com/IvanVeremchuk/one-task
cd one-task
node server.mjs
```

Open http://localhost:4620. Three example cards are there to try. Stop it with Ctrl+C.

- The big button does the thing: open a page, save your answer, go to the next step.
- **Done** takes the card away and the next one comes. It is on cards where the work happens somewhere else; the others end with their big button.
- **Later** moves the card to the end.
- **Too hard** gives it back to the agent. You can write why.
- **Undo** takes back the last press.

## Your agent

Paste the lines from [AGENT.md](AGENT.md) into your `CLAUDE.md`, or wherever your agent reads its instructions. Change the path in them if the folder is somewhere else.

The agent writes cards into `my-tasks/tasks.json` and reads your answers from `my-tasks/answers.jsonl`. New cards show up within seconds. A broken file changes nothing on the page: the last good cards stay.

`my-tasks` is made at the first start and is kept out of git, so your cards don't get uploaded with the code.

## Settings

Copy `settings.example.json` to `settings.json` and start again.

| Setting | What it is |
|---|---|
| `port` | The number in the address, 4620 if you change nothing |
| `folder` | Where your cards and answers live. Use a new, empty folder: it is made for you and kept out of git |
| `run` | The run button, `false` = off |
| `runMinutes` | A command that takes longer is stopped |

## The run button

A card can hold a command. As delivered, the page never runs it: you see it in full and can copy it.

Turning the button on means: **when you press it, that command runs on your computer with all your rights, as if you had typed it in a terminal.** It can delete files or send things out. It starts in your home folder, not in the one-task folder, so write full paths. To turn it on:

1. Set `"run": true` in `settings.json`.
2. Write the exact commands into `my-tasks/allowed.json`, for example `["cd ~/my-project && npm run backup"]`.
3. Start the page yourself in a terminal. It lists the commands and asks. Only the ones you say `yes` to can run, until you stop the page. The next start asks again.

It needs bash, so there is no run button on Windows.

## What is protected, and what is not

Protected:

- The page answers only on this computer, not in your network.
- Other websites you visit can't read it, press its buttons or show it inside their own page.
- The browser sends only the card's name, never a command. A command runs only if it stands word for word in the list you said yes to.
- If the agent adds a line to `allowed.json` later, nothing happens until you start again, and then you see that line in the question. Read the list each time.

Not protected:

- **This does not lock your agent in.** Programs that run under your name, the agent too, can change the cards and the answers, and can press the buttons without you, the run button for allowed commands too. An answer in the file is no proof that a person pressed.
- An agent that may use a terminal can run commands without this page. It could also fake your yes, or change `server.mjs`. What your agent may do is set in the agent's own permissions, not here.
- Your yes is for the words of a command, not for the script behind it. If the agent can change `backup.sh`, it can change what `bash backup.sh` does.
- A link goes wherever the agent wrote. Look at the address before you type anything there.
- Other user accounts on this computer can open the page too, and press its buttons, the run button too when it is on.
- There is no login, and the files are plain text. Whatever a command prints (the last 20 lines) is saved in them too. No passwords in cards.

## Tests

```
node --test test.mjs
```

They use a free port and a throwaway folder, not your cards. Tried on a Mac with Node 26. Not tried on Linux or Windows.

## Licence

[MIT](LICENSE)
