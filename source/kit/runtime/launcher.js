'use strict';
// Use the entry point handed over by MainApp; its name and icon remain in the
// manager's resource bundles. Older donor SDKs can still map the entry state.
async function enableEntry(app, rhmi, uuid, state) {
    const entries = typeof app.getEntryPoints === 'function' ? app.getEntryPoints() : [];
    const entry = entries.find(ep => ep.getDescription && ep.getDescription().uuid === uuid);
    if (entry && typeof entry.init === 'function') await entry.init();
    await rhmi.mapEntryState(uuid, state);
    if (entry && typeof entry.setAvailability === 'function') await entry.setAvailability('ENABLED');
}

module.exports = { enableEntry };
