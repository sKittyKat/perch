package app.perch.android;

import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.SocketAddress;
import java.net.StandardProtocolFamily;
import java.nio.ByteBuffer;
import java.nio.channels.DatagramChannel;
import java.nio.channels.SelectionKey;
import java.nio.channels.Selector;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * The phone's side of a desk's swept door.
 *
 * A mobile network usually gives every destination a different, random outside port, so nobody
 * can say which port this phone will write from. The desk therefore opens its side for a few
 * thousand ports of this phone's address at once, and the phone writes to the desk's door from
 * a few hundred ports of its own: the fan. Where one of them comes out on a port the desk
 * opened, its packet gets in and the door answers on it. That port then carries the session,
 * directly and at full speed.
 *
 * The connection itself lives in the page and cannot take over a port. So the fan stands in
 * between: it holds one local port, the page is told that the desk lives there, and the fan
 * passes the packets both ways unchanged. They stay encrypted end to end.
 *
 * Plain Java on purpose (no Android classes), so the same file is tested on a PC.
 */
final class Fan implements Runnable {
    /** Called once, from the fan's own thread. */
    interface Done {
        void result(boolean ok, String address, int port);
    }

    private static final byte[] KNOCK = {'P', 'F', 'K', '1'};
    private static final byte[] ACK = {'P', 'F', 'A', '1'};
    private static final int TOKEN = 12;
    private static final long[] VOLLEYS_MS = {0, 150, 400, 800}; // a lost packet must not cost the try
    private static final long WAIT_MS = 1500;
    private static final int MAX_PORTS = 512;
    private static final int MAX_INNER = 8;

    private final InetSocketAddress door;
    private final byte[] knock;
    private final byte[] ack;
    private final int count;
    private final int[] inner;
    private final Done done;
    private volatile boolean closed;
    private volatile Selector selector;

    private Fan(InetSocketAddress door, byte[] token, int count, int[] inner, Done done) {
        this.door = door;
        this.knock = join(KNOCK, token);
        this.ack = join(ACK, token);
        this.count = Math.max(1, Math.min(MAX_PORTS, count));
        this.inner = inner == null ? new int[0] : inner;
        this.done = done;
    }

    /**
     * ip, port: the door's outside address. token: this round's, as the desk sent it.
     * count: how many ports to write from. inner: the ports the page's connection uses.
     * Null when the request makes no sense; otherwise the answer comes through "done".
     */
    static Fan open(String ip, int port, byte[] token, int count, int[] inner, Done done) {
        if (ip == null || !ip.matches("\\d{1,3}(\\.\\d{1,3}){3}") || port < 1 || port > 65535 || token == null || token.length != TOKEN || done == null) {
            return null;
        }
        final Fan fan;
        try {
            fan = new Fan(new InetSocketAddress(InetAddress.getByName(ip), port), token, count, inner, done);
        } catch (Exception e) {
            return null;
        }
        Thread thread = new Thread(fan, "perch-fan");
        thread.setDaemon(true);
        thread.start();
        return fan;
    }

    void close() {
        closed = true;
        Selector s = selector;
        if (s != null) {
            s.wakeup();
        }
    }

    @Override
    public void run() {
        boolean told = false;
        List<DatagramChannel> ports = new ArrayList<>();
        DatagramChannel outer = null;
        DatagramChannel inside = null;
        Selector sel = null;
        try {
            sel = Selector.open();
            selector = sel;
            InetAddress local = localAddress(door.getAddress());
            for (int i = 0; i < count && !closed; i++) {
                try {
                    ports.add(port(sel, local));
                } catch (Exception e) {
                    break; // the system gives no more: the ones that opened are tried
                }
            }
            ByteBuffer buf = ByteBuffer.allocate(2048);

            // every port writes to the door a few times; the first that is answered stays
            long start = now();
            int volley = 0;
            while (!closed && outer == null && !ports.isEmpty()) {
                long at = now() - start;
                while (volley < VOLLEYS_MS.length && at >= VOLLEYS_MS[volley]) {
                    for (DatagramChannel ch : ports) {
                        try {
                            ch.send(ByteBuffer.wrap(knock), door);
                        } catch (Exception ignored) {
                            // one port that cannot write does not stop the others
                        }
                    }
                    volley++;
                }
                if (at >= WAIT_MS) {
                    break;
                }
                long until = volley < VOLLEYS_MS.length ? Math.min(VOLLEYS_MS[volley], WAIT_MS) : WAIT_MS;
                sel.select(Math.max(1, until - at));
                for (SelectionKey key : sel.selectedKeys()) {
                    DatagramChannel ch = (DatagramChannel) key.channel();
                    buf.clear();
                    SocketAddress from = ch.receive(buf);
                    buf.flip();
                    if (outer == null && door.equals(from) && same(buf, ack)) {
                        outer = ch;
                    }
                }
                sel.selectedKeys().clear();
            }
            for (DatagramChannel ch : ports) {
                if (ch != outer) {
                    shut(ch);
                }
            }
            ports.clear();
            if (closed || outer == null) {
                return;
            }

            // the port that got through carries the session; the page writes to a local one
            inside = port(sel, local);
            int insidePort = ((InetSocketAddress) inside.getLocalAddress()).getPort();
            for (int i = 0; i < inner.length && i < MAX_INNER; i++) {
                if (inner[i] > 0 && inner[i] < 65536) {
                    inside.send(ByteBuffer.wrap(new byte[] {0}), new InetSocketAddress(local, inner[i]));
                }
            }
            told = true;
            done.result(true, local.getHostAddress(), insidePort);

            InetSocketAddress page = null;
            while (!closed) {
                sel.select(1000);
                for (SelectionKey key : sel.selectedKeys()) {
                    if (!key.isValid()) {
                        continue;
                    }
                    DatagramChannel ch = (DatagramChannel) key.channel();
                    for (;;) {
                        buf.clear();
                        SocketAddress from = ch.receive(buf);
                        if (from == null) {
                            break;
                        }
                        buf.flip();
                        if (ch == outer) {
                            if (page != null && door.equals(from) && !same(buf, ack)) {
                                inside.send(buf, page);
                            }
                        } else {
                            InetSocketAddress who = (InetSocketAddress) from;
                            if (page == null) {
                                if (!own(who.getAddress(), local)) {
                                    continue; // only this phone's own connection may use it
                                }
                                page = who;
                            }
                            if (page.equals(who)) {
                                outer.send(buf, door);
                            }
                        }
                    }
                }
                sel.selectedKeys().clear();
            }
        } catch (Exception ignored) {
            // whatever went wrong, the page hears "no" and the session takes another way
        } finally {
            for (DatagramChannel ch : ports) {
                shut(ch);
            }
            shut(outer);
            shut(inside);
            if (sel != null) {
                try {
                    sel.close();
                } catch (Exception ignored) {
                    // closing is best effort
                }
            }
            if (!told) {
                done.result(false, "", 0);
            }
        }
    }

    private static DatagramChannel port(Selector sel, InetAddress local) throws Exception {
        DatagramChannel ch = DatagramChannel.open(StandardProtocolFamily.INET);
        try {
            ch.configureBlocking(false);
            ch.bind(new InetSocketAddress(local, 0));
            ch.register(sel, SelectionKey.OP_READ);
            return ch;
        } catch (Exception e) {
            shut(ch);
            throw e;
        }
    }

    /** The address this phone uses to reach the door. Nothing is sent to find it. */
    private static InetAddress localAddress(InetAddress toward) throws Exception {
        try (DatagramSocket probe = new DatagramSocket()) {
            probe.connect(toward, 9);
            InetAddress a = probe.getLocalAddress();
            if (a instanceof Inet4Address && !a.isAnyLocalAddress()) {
                return a;
            }
        } catch (Exception ignored) {
            // the list of this phone's own addresses is asked instead
        }
        for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            if (!nic.isUp() || nic.isLoopback()) {
                continue;
            }
            for (InetAddress a : Collections.list(nic.getInetAddresses())) {
                if (a instanceof Inet4Address) {
                    return a;
                }
            }
        }
        throw new IllegalStateException("no address");
    }

    private static boolean own(InetAddress a, InetAddress local) {
        try {
            return a.equals(local) || a.isLoopbackAddress() || NetworkInterface.getByInetAddress(a) != null;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean same(ByteBuffer buf, byte[] bytes) {
        if (buf.remaining() != bytes.length) {
            return false;
        }
        for (int i = 0; i < bytes.length; i++) {
            if (buf.get(buf.position() + i) != bytes[i]) {
                return false;
            }
        }
        return true;
    }

    private static byte[] join(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    private static long now() {
        return System.nanoTime() / 1_000_000L;
    }

    private static void shut(DatagramChannel ch) {
        if (ch != null) {
            try {
                ch.close();
            } catch (Exception ignored) {
                // closing is best effort
            }
        }
    }
}
