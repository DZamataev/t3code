import { test, WEB } from "../t3.ts";

test(
  "Settings About says this build sends no product usage data by default",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.open("/settings/about");
    await screen
      .getByText("This build of T3 Code doesn't send product usage data by default.", {
        exact: false,
      })
      .waitFor();
    await app.screenshot("about-privacy-row");
  },
);
