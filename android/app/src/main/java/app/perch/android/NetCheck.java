package app.perch.android;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.net.StandardProtocolFamily;
import java.nio.ByteBuffer;
import java.nio.channels.DatagramChannel;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.security.SecureRandom;

/**
 * What this phone's network does with the ports it writes from.
 *
 * A few ports of this phone each ask two address-echo (STUN) servers "where do you see me?".
 * The answers go to the desk, which reads from them whether the network hides its ports (the
 * same port comes out differently towards different servers), whether it uses more than one
 * outside address, and whether it hands ports out in a row. The desk aims its sweep with that
 * (see Fan) and writes it into its connection log.
 *
 * The result is JSON: one row per port, one entry per server, each ["ip", port] or null.
 * Plain Java on purpose (no Android classes), so the same file is tested on a PC.
 */
final class NetCheck implements Runnable {
    /** Called once, from the check's own thread. */
    interface Done {
        void result(String json);
    }

    private static final long[] SENDS_MS = {0, 250, 600}; // a lost packet must not cost the answer
    private static final long WAIT_MS = 1400;
    private static final int MAX_SERVERS = 3;
    private static final int MAX_PORTS = 4;

    private final String[] servers;
    private final int count;
    private final Done done;

    private NetCheck(String[] servers, int count, Done done) {
        this.servers = servers;
        this.count = Math.max(1, Math.min(MAX_PORTS, count));
        this.done = done;
    }

    /** servers: "host:port" each. False when the request makes no sense. */
    static boolean start(String[] servers, int ports, Done done) {
        if (servers == null || servers.length < 1 || servers.length > MAX_SERVERS || done == null) {
            return false;
        }
        for (String s : servers) {
            if (s == null || !s.matches("[A-Za-z0-9.-]{1,80}:\\d{1,5}")) {
                return false;
            }
        }
        Thread thread = new Thread(new NetCheck(servers.clone(), ports, done), "perch-net");
        thread.setDaemon(true);
        thread.start();
        return true;
    }

    @Override
    public void run() {
        String out = "[]";
        try {
            out = measure();
        } catch (Exception ignored) {
            // nothing measured: the desk goes without
        }
        done.result(out);
    }

    private String measure() throws Exception {
        InetSocketAddress[] to = new InetSocketAddress[servers.length];
        for (int i = 0; i < servers.length; i++) {
            to[i] = find(servers[i]);
        }
        String[][] seen = new String[count][servers.length];
        byte[][][] ids = new byte[count][servers.length][];
        DatagramChannel[] ports = new DatagramChannel[count];
        SecureRandom random = new SecureRandom();
        Selector sel = Selector.open();
        try {
            for (int p = 0; p < count; p++) {
                DatagramChannel ch = DatagramChannel.open(StandardProtocolFamily.INET);
                ports[p] = ch;
                ch.configureBlocking(false);
                ch.bind(new InetSocketAddress(0));
                ch.register(sel, SelectionKey.OP_READ, p);
                for (int s = 0; s < servers.length; s++) {
                    ids[p][s] = new byte[12];
                    random.nextBytes(ids[p][s]);
                }
            }
            ByteBuffer buf = ByteBuffer.allocate(1024);
            long start = System.nanoTime() / 1_000_000L;
            int sent = 0;
            int open = 0;
            for (InetSocketAddress a : to) {
                open += a == null ? 0 : count;
            }
            while (open > 0) {
                long at = System.nanoTime() / 1_000_000L - start;
                while (sent < SENDS_MS.length && at >= SENDS_MS[sent]) {
                    // in a fixed order, so the desk can read the order of handing out from it
                    for (int p = 0; p < count; p++) {
                        for (int s = 0; s < servers.length; s++) {
                            if (to[s] != null && seen[p][s] == null) {
                                try {
                                    ports[p].send(ByteBuffer.wrap(request(ids[p][s])), to[s]);
                                } catch (Exception ignored) {
                                    // one port that cannot write does not stop the others
                                }
                            }
                        }
                    }
                    sent++;
                }
                if (at >= WAIT_MS) {
                    break;
                }
                long until = sent < SENDS_MS.length ? Math.min(SENDS_MS[sent], WAIT_MS) : WAIT_MS;
                sel.select(Math.max(1, until - at));
                for (SelectionKey key : sel.selectedKeys()) {
                    int p = (Integer) key.attachment();
                    for (;;) {
                        buf.clear();
                        SocketAddress from = ((DatagramChannel) key.channel()).receive(buf);
                        if (from == null) {
                            break;
                        }
                        buf.flip();
                        byte[] packet = new byte[buf.remaining()];
                        buf.get(packet);
                        for (int s = 0; s < servers.length; s++) {
                            if (seen[p][s] == null && answers(packet, ids[p][s])) {
                                String where = mapped(packet);
                                if (where != null) {
                                    seen[p][s] = where;
                                    open--;
                                }
                            }
                        }
                    }
                }
                sel.selectedKeys().clear();
            }
        } finally {
            for (DatagramChannel ch : ports) {
                if (ch != null) {
                    try {
                        ch.close();
                    } catch (Exception ignored) {
                        // closing is best effort
                    }
                }
            }
            try {
                sel.close();
            } catch (Exception ignored) {
                // closing is best effort
            }
        }
        StringBuilder json = new StringBuilder("[");
        for (int p = 0; p < count; p++) {
            json.append(p == 0 ? "[" : ",[");
            for (int s = 0; s < servers.length; s++) {
                json.append(s == 0 ? "" : ",").append(seen[p][s] == null ? "null" : seen[p][s]);
            }
            json.append("]");
        }
        return json.append("]").toString();
    }

    /** The server's IPv4 address, or null when it has none or cannot be found. */
    private static InetSocketAddress find(String server) {
        try {
            int cut = server.lastIndexOf(':');
            int port = Integer.parseInt(server.substring(cut + 1));
            if (port < 1 || port > 65535) {
                return null;
            }
            for (InetAddress a : InetAddress.getAllByName(server.substring(0, cut))) {
                if (a instanceof Inet4Address) {
                    return new InetSocketAddress(a, port);
                }
            }
        } catch (Exception ignored) {
            // this server is left out
        }
        return null;
    }

    /** A STUN binding request: type 1, no attributes, the magic cookie, a 12-byte id. */
    private static byte[] request(byte[] id) {
        byte[] out = new byte[20];
        out[1] = 0x01;
        out[4] = 0x21;
        out[5] = 0x12;
        out[6] = (byte) 0xa4;
        out[7] = 0x42;
        System.arraycopy(id, 0, out, 8, 12);
        return out;
    }

    private static boolean answers(byte[] packet, byte[] id) {
        if (packet.length < 20 || packet[0] != 0x01 || packet[1] != 0x01) {
            return false;
        }
        for (int i = 0; i < 12; i++) {
            if (packet[8 + i] != id[i]) {
                return false;
            }
        }
        return true;
    }

    /** The address in a binding answer, as the JSON entry ["ip",port]; null when it has none. */
    private static String mapped(byte[] packet) {
        int end = Math.min(packet.length, 20 + (((packet[2] & 0xff) << 8) | (packet[3] & 0xff)));
        String plain = null;
        for (int at = 20; at + 4 <= end; ) {
            int type = ((packet[at] & 0xff) << 8) | (packet[at + 1] & 0xff);
            int len = ((packet[at + 2] & 0xff) << 8) | (packet[at + 3] & 0xff);
            int v = at + 4;
            if ((type == 0x0020 || type == 0x0001) && len >= 8 && v + 8 <= end && packet[v + 1] == 0x01) {
                boolean xor = type == 0x0020;
                int port = (((packet[v + 2] & 0xff) << 8) | (packet[v + 3] & 0xff)) ^ (xor ? 0x2112 : 0);
                int[] cookie = {0x21, 0x12, 0xa4, 0x42};
                StringBuilder ip = new StringBuilder();
                for (int i = 0; i < 4; i++) {
                    ip.append(i == 0 ? "" : ".").append((packet[v + 4 + i] & 0xff) ^ (xor ? cookie[i] : 0));
                }
                String entry = "[\"" + ip + "\"," + port + "]";
                if (xor) {
                    return entry;
                }
                plain = entry;
            }
            at = v + len + ((4 - (len % 4)) % 4);
        }
        return plain;
    }
}
