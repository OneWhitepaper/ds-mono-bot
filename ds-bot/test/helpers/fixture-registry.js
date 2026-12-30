// Registry tests inject a local fetch fixture. MoMo's production default is the offline catalog.
process.env.DS_BOT_PLUGIN_REGISTRY = 'https://registry.example.test/catalog.json'
