
const VERSION = "1.0";

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "GET") {
        return res.status(405).json({
            error: "METHOD_NOT_ALLOWED"
        });
    }

    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

    const publicKey =
        process.env.SUPABASE_PUBLISHABLE_KEY ||
        process.env.SUPABASE_ANON_KEY ||
        process.env.SUPABASE_KEY;

    if (!url || !key || !publicKey) {
        return res.status(500).json({
            error: "MISSING_CONFIGURATION"
        });
    }

    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
        return res.status(401).json({
            error: "LOGIN_REQUIRED"
        });
    }

    const headers = {
        apikey: key,
        Authorization: `Bearer ${key}`
    };

    async function request(path, options = {}) {
        const response = await fetch(`${url}${path}`, {
            ...options,
            headers: {
                ...headers,
                ...(options.headers || {})
            }
        });

        if (!response.ok) {
            throw new Error(`SUPABASE_${response.status}`);
        }

        return response.json();
    }

    async function readAll(table, select, filter = "") {
        const rows = [];
        const pageSize = 500;
        let offset = 0;

        while (true) {
            const batch = await request(
                `/rest/v1/${table}?select=${select}` +
                `&order=id.asc${filter}` +
                `&limit=${pageSize}&offset=${offset}`
            );

            rows.push(...batch);

            if (batch.length < pageSize) break;

            offset += batch.length;
        }

        return rows;
    }

    try {
        // Weryfikacja sesji użytkownika.

        const userResponse = await fetch(
            `${url}/auth/v1/user`,
            {
                headers: {
                    apikey: publicKey,
                    Authorization: authorization
                }
            }
        );

        if (!userResponse.ok) {
            return res.status(401).json({
                error: "INVALID_SESSION"
            });
        }

        const user = await userResponse.json();

        if (!user.id) {
            return res.status(401).json({
                error: "INVALID_USER"
            });
        }

        // Sprawdzenie uprawnień administratora.

        const admins = await request(
            "/rest/v1/admin_users" +
            "?select=user_id" +
            `&user_id=eq.${encodeURIComponent(user.id)}` +
            "&limit=1"
        );

        if (!admins.length) {
            return res.status(403).json({
                error: "ACCESS_DENIED"
            });
        }

        // Pobieranie statystyk.

        const now = new Date();

        const since = new Date(
            now.getTime() - 30 * 86400000
        ).toISOString();

        const [searches, feedback] = await Promise.all([
            readAll(
                "search_analytics",
                "*",
                `&created_at=gte.${encodeURIComponent(since)}`
            ),
            readAll(
                "track_feedback",
                "id,reaction,search_mode"
            )
        ]);

        let usersCount = 0;
        let usersPage = 1;

        while (true) {
            const data = await request(
                `/auth/v1/admin/users?page=${usersPage}` +
                "&per_page=100"
            );

            const users = data.users || [];

            usersCount += users.length;

            if (users.length < 100) break;

            usersPage++;
        }

        const successful = searches.filter(
            item => item.success === true
        );

        const sum = (rows, field) =>
            rows.reduce(
                (total, row) =>
                    total + (Number(row[field]) || 0),
                0
            );

        const percentage = (part, total) =>
            total ? Math.round(part / total * 100) : null;

        const positive = feedback.filter(
            item => item.reaction === "match"
        ).length;

        const negative = feedback.filter(
            item => item.reaction === "no_match"
        ).length;

        const rated = positive + negative;

        // Statystyki poszczególnych trybów.

        const modes = [
            "mixed",
            "underground",
            "deep"
        ].map(mode => {
            const modeSearches = searches.filter(
                item => item.search_mode === mode
            );

            const modeFeedback = feedback.filter(
                item => item.search_mode === mode
            );

            const likes = modeFeedback.filter(
                item => item.reaction === "match"
            ).length;

            const dislikes = modeFeedback.filter(
                item => item.reaction === "no_match"
            ).length;

            return {
                mode,
                searches: modeSearches.length,
                positive: likes,
                negative: dislikes,
                approvalRate: percentage(
                    likes,
                    likes + dislikes
                )
            };
        });

        // Aktywność w ostatnich siedmiu dniach.

        const activity = [];

        for (let i = 6; i >= 0; i--) {
            const date = new Date(
                now.getTime() - i * 86400000
            );

            const day = date.toISOString().slice(0, 10);

            activity.push({
                date: day,
                searches: searches.filter(
                    item =>
                        String(item.created_at)
                            .startsWith(day)
                ).length
            });
        }

        return res.status(200).json({
            status: "ok",
            version: VERSION,
            periodDays: 30,

            overview: {
                users: usersCount,
                searches: searches.length,
                successfulSearches: successful.length,
                failedSearches:
                    searches.length - successful.length,

                averageDurationMs: successful.length
                    ? Math.round(
                        sum(successful, "duration_ms") /
                        successful.length
                    )
                    : null,

                results: sum(searches, "results_count"),
                verified: sum(searches, "verified_count"),

                groqCalls: sum(searches, "groq_calls"),
                groqTokens: sum(searches, "groq_tokens"),

                lastfmErrors: sum(searches, "lastfm_errors"),
                catalogErrors: sum(searches, "catalog_errors"),

                personalizedSearches: searches.filter(
                    item => item.personalization_applied
                ).length,

                authenticatedSearches: searches.filter(
                    item => item.authenticated
                ).length,

                guestSearches: searches.filter(
                    item => !item.authenticated
                ).length
            },

            feedback: {
                total: rated,
                positive,
                negative,
                approvalRate: percentage(positive, rated),
                period: "all_time"
            },

            modes,
            activity
        });

    } catch (error) {
        console.error("Taster Admin:", error.message);

        return res.status(500).json({
            error: "ADMIN_API_ERROR"
        });
    }
};
