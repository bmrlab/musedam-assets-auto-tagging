import { getAuthSession } from "@/app/(auth)/requestAuth";
import { getTaggingSettings } from "@/app/(tagging)/tagging/settings/lib";
import { redirect } from "next/navigation";
import TestClient from "./TestClient";

export default async function TestPage() {
  const session = await getAuthSession();

  if (!session?.user || !session?.team) {
    redirect("/auth/signin");
  }

  const { sourceWeights } = await getTaggingSettings(session.team.id);
  return <TestClient teamSourceWeights={sourceWeights} />;
}
