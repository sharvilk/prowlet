🟡 **\`amount\_cents\` can be negative**
This can wait.

The form checks the amount, the route does not, so another client can send a refund of -500 cents.

**What would fix it:** Refuse amounts below 1 in the schema.
