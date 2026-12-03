# Devices leave the matchmaking server once linked

The matchmaking server (a PeerJS server, see `src/lib/peer.ts`) only introduces
two devices. Once their direct link is open, everything goes over the link. But
PeerJS keeps every device's connection to the server open for as long as the
page is, in case someone else calls it. With every kiosk, Student link phone and
teacher's computer holding a connection all day, the server hit its limit of
about 1,000 open connections and turned new devices away.

So a device stays on the server only while someone may still need to find it:

- **The kiosk and Student link phones** only ever dial. A few seconds after
  their link opens, they leave the server (`peer.disconnect()`, which keeps
  open links). When the link drops, they come back under the same address
  (`peer.reconnect()`) and dial again.
- **The teacher's computer, for the kiosk**, is dialled. It leaves once the
  paired kiosk is connected and no replaced kiosk still owes returns, and comes
  back as soon as that link drops, or a kiosk is paired, replaced or let go.
- **The Student link address** (`hallway-room-<code>`, ADR 0019) and **pairing
  codes** stay on the server: students and new devices arrive at any time.

The few seconds' wait lets the last setup messages between the two devices
through the server before it's left.

## Consequences

- A teacher's computer that's off the server can't be found until it notices
  its kiosk link dropped. A link that drops quietly (the kiosk's battery dies)
  is noticed by the heartbeat within about 15 seconds, so a kiosk can take that
  long to get back in.
- With two Happy Hallways tabs open, the tab holding the laptop's address
  leaves the server while its kiosk is connected, so the other tab can claim
  the address. Whichever tab holds it when the kiosk next dials is the one it
  talks to; the other tab sees "taken" or reads the kiosk's last-seen time,
  and shows the kiosk as online either way.
- A server outage no longer disturbs a connected kiosk or phone at all, since
  they aren't connected to it.
