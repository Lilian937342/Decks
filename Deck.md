# Deck creation documentation

## File Structure

```
deck_root/
├── *.sqlite or *.db
├── algorithm.js
├── media/ -> All static files used by the deck (images, audio, etc.)
└── models/
    └── */<model-folder>/
        ├── front|index|app.html -> Front template
        ├── back.html -> Back template (optional)
        ├── *.css -> Model styles
        └── *.js -> Model scripts
└── settings|dashboard/
    └── app|index.html -> Dashboard of the deck
    └── *.css -> Settings styles
    └── *.js -> Settings scripts
```

## Database

A sqlite database used to store any data needed by the deck. Never accessed directly by the main app, only through the
`algorithm.js` file, so no mandatory structure is required. The database can be named anything, but must have a
`.sqlite` or `.db` extension.
No need to store deck specific settings in the database as they will be stored in the main app database as a JSON
object.

## Algorithm

The `algorithm.js` file is a js app that will be launched by the main app in a web worker.
It communicates with the main app through a bridge that allows different methods.
A shortcut file exists to setup the bridge and the sqlite proxy for database access (see `algorithm-bridge.ts`).
Prefered orm to access database is drizzle-orm.


## Card generation
Cards are iframes that load the front and back (if any) templates of the model.
They can use the `iframe-bridge.ts` to communicate with the main app and receive data or send events.

