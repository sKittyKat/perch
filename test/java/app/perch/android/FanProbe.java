package app.perch.android;

import java.util.Base64;

/**
 * Runs the phone's Fan on a PC, for test/fan-java.test.js.
 * Arguments: the door's address and port, the round's token (base64), how many ports, and the
 * port of the test's own "connection". Prints "ok <address> <port>" or "no", then stays until
 * its input closes.
 */
public final class FanProbe {
    public static void main(String[] args) throws Exception {
        Fan fan = Fan.open(args[0], Integer.parseInt(args[1]), Base64.getDecoder().decode(args[2]), Integer.parseInt(args[3]),
                new int[] {Integer.parseInt(args[4])},
                (ok, address, port) -> {
                    System.out.println(ok ? "ok " + address + " " + port : "no");
                    System.out.flush();
                });
        if (fan == null) {
            System.out.println("refused");
            System.out.flush();
            return;
        }
        while (System.in.read() >= 0) {
            // wait for the test to finish
        }
        fan.close();
    }
}
