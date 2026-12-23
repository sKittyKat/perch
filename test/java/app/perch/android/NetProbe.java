package app.perch.android;

/**
 * Runs the phone's NetCheck on a PC, for test/netcheck.test.js.
 * Arguments: the servers, "host:port" each. Prints the result (JSON), or "refused".
 */
public final class NetProbe {
    public static void main(String[] args) throws Exception {
        final Object lock = new Object();
        final String[] out = {null};
        boolean started = NetCheck.start(args, 3, json -> {
            synchronized (lock) {
                out[0] = json;
                lock.notifyAll();
            }
        });
        if (!started) {
            System.out.println("refused");
            return;
        }
        synchronized (lock) {
            long until = System.currentTimeMillis() + 5000;
            while (out[0] == null && System.currentTimeMillis() < until) {
                lock.wait(200);
            }
        }
        System.out.println(out[0] == null ? "nothing" : out[0]);
    }
}
