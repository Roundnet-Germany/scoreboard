import { auth, signOut } from "./firebase_config.js?v=4";

export class User {
    /**
     * @param {Object} props
     * @param {string} props.email
     * @param {string|null} props.orgId - The account's org (accounts/<uid>/org)
     * @param {string} props.orgName
     * @param {Array<{org: string, orgName: string, court: number, channel: number}>} props.courts
     *        Courts this account may operate - admins get all of them
     * @param {boolean} props.isAdmin
     * @param {boolean} [props.isOwner] - Owner of a self-service org (sign-up on the
     *        site): may add and remove the org's courts in the account panel
     */
    constructor({ email, orgId, orgName, courts, isAdmin, isOwner = false }) {
        this.email = email;
        this.orgId = orgId;
        this.displayName = orgName || email;
        this.courts = courts;
        this.isAdmin = isAdmin;
        this.isOwner = isOwner;
        this.orgName = orgName;
        // Internal channel numbers (match-<n>) for the permission checks in Scoreboard
        this.channels = courts.map((c) => c.channel);
        this.isAuthenticated = true;
    }

    /** Court entry for an internal channel number, or null. */
    courtForChannel(channel) {
        return this.courts.find((c) => c.channel === Number(channel)) || null;
    }

    logout() {
        this.isAuthenticated = false;
        signOut(auth).then(() => {
            console.log(`${this.email} is now logged out.`);
            // The page reloads - main.js shows the "Logged out" toast afterwards
            try { sessionStorage.setItem('signed_out', '1'); } catch { /* storage blocked */ }
            location.reload();
        }).catch((err) => {
            console.error("Logout error:", err);
            location.reload();
        });
    }
}
