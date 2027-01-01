# Arky CLI

`arky` runs every call of [`arky-sdk`](https://www.npmjs.com/package/arky-sdk) from the command line and keeps a space's setup as files.

```sh
npm install --global arky-cli
```

## Sign in

Agents and scripts use an API token. People use an email code.

```sh
export ARKY_API_TOKEN=…

arky login --space-id <space_id> --email ana@example.com
arky login --code 123456
arky login --pin 1234
```

The PIN is asked for only when the person has one or has to choose one. The login is kept in `~/.arky`. `arky auth logout` ends it. When `ARKY_API_TOKEN` is set, it is used instead of the login.

`ARKY_API_URL` points the tool at another server, for example `http://127.0.0.1:8000`.

## Find a command

There is one command for each SDK call. `space.market.create` is `arky market create`.

```sh
arky --help                    # every command
arky market --help             # the commands for markets
arky market create --help      # every field, its type, allowed values and an example
arky describe market           # the whole model and every model it uses
```

In the help `<string>` or `<MarketSeller>` is a type, a plain word is an allowed value, and `?` after a name means the field can be left out.

## Run it

```sh
arky market get --space-id <space_id> --id <id>
arky market create --input market.json
cat market.json | arky market create --input - --key bih
```

- A flag is a field's name with dashes: `space_id` is `--space-id`.
- Texts, numbers and yes/no values are written as they are. Lists and objects are JSON: `--countries '["ba"]'`.
- `--input` reads the whole input from a JSON file, or from a pipe with `-`. Flags win over it.
- A file to upload is given as its path: `--file logo.png`.
- You make the UUID of everything you create and send it as `id`. Sending the same create again does not make a second one.

The answer is always JSON on standard output. A failure is JSON on standard error:

```json
{ "error": { "code": "MARKET.KEY_TAKEN", "message": "The key is taken", "status": 409 } }
```

| Exit code | Meaning |
|---|---|
| 0 | Done |
| 1 | Arky refused the call or could not be reached |
| 2 | Wrong command, flag or file |

The tool never waits for an answer.

Work that Arky could not finish, such as a message or a payment report, stands in `arky jobs find`. Try one again with `arky jobs retry` or drop it with `arky jobs dismiss`.

## Setup as files

```sh
arky pull --space-id <space_id>                 # saves the setup in ./arky
arky apply --space-id <space_id> --dry-run      # lists what would change
arky apply --space-id <space_id>                # sends it
```

- One file holds one item: `arky/market/bih.json`, `arky/booking-service/checkup.json`.
- What belongs to another item stands in a folder with its name: `arky/zone/bih/sarajevo.json` is a zone of the market `bih`, `arky/product-variant/crown/small.json` a variant of the product `crown`.
- A file is matched by its `key`, or by its `id` when that kind of item has no key. What belongs to another item, such as a zone, a variant or a plan, is matched within that item, because every market can have a zone with the same key.
- A file says only what it holds. A field you leave out is not compared and stays as it is.
- Items are created in the order they need each other. Name another item by its `id`.
- Applying the same files twice changes nothing. Nothing is ever deleted: use `arky market delete`.
- When a file is refused, the answer names the file and what was already sent. Correct it and apply again.
- An index is matched by its `key`. A changed index is built anew and takes over when it is ready.
- Records can hold personal data, so they are left out unless you name their collections: `arky pull --space-id <space_id> --records service-text,product-text`.
- Lists come from the space's indexes. `unlisted` in the answer of `arky pull` names what has no index yet.
- Items with a secret, such as webhooks, are listed in `skipped`. Arky never shows the secret again.
- `files`, `space_settings`, `companies`, and `team` are left out of `pull` and `apply`, and are listed in `not_pulled` in the answer of `arky pull`.
- A card payment names its login by `provider_id` and a Croatian or online fiscal device does the same, so connect the login first with `arky provider connect-…`, for example `arky provider connect-monri`. The login itself is never saved as a file.
- An experiment is created as a draft. Start it with `arky experiments start`.

## Work on this tool

`npm run build` reads the types of the installed `arky-sdk` and makes the commands from them, so there are no API types in this repository. `npm test` runs the tests. `npm run test:connected` starts an Arky test server from `../server`, or from the folder in `ARKY_SERVER_DIR`, and runs against it.
