import { useEffect, useState } from "react";
import Header from "./components/Header.jsx";
import ConnectScreen from "./components/ConnectScreen.jsx";
import { useWallet } from "./hooks/useWallet.js";
import { useProfile } from "./hooks/useProfile.js";
import { ROLES } from "./lib/roles.js";
import ManufacturerDashboard from "./pages/ManufacturerDashboard.jsx";
import DistributorDashboard from "./pages/DistributorDashboard.jsx";
import PharmacyDashboard from "./pages/PharmacyDashboard.jsx";
import RegulatorDashboard from "./pages/RegulatorDashboard.jsx";
import AdminDashboard from "./pages/AdminDashboard.jsx";
import PrescriberDashboard from "./pages/PrescriberDashboard.jsx";
import PrescriptionPage from "./pages/PrescriptionPage.jsx";
import RecallsPage from "./pages/RecallsPage.jsx";
import { NotRegistered, WrongNetwork } from "./pages/Holding.jsx";
import VerifyPage from "./pages/VerifyPage.jsx";
import { AcceptAdminInvite, PauseBanner, usePauseState } from "./components/emergency.jsx";
import DevPage from "./pages/DevPage.jsx";

// "#/verify", "#/verify/<batch>" or "#/verify/<batch>/<pack secret>" opens
// the public verify page, "#/rx/<id>/<secret>" a patient's prescription,
// "#/recalls" the public recall bulletin, "#/dev" the developer page;
// anything else is the dashboard.
function useRoute() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  const [, page, arg, pack] = hash.split("/");
  if (page === "rx" && /^\d+$/.test(arg ?? "") && /^[0-9a-fA-F]{64}$/.test(pack ?? "")) return { page: "rx", rxId: arg, secret: `0x${pack.toLowerCase()}` };
  if (page === "verify") return { page: "verify", batchId: arg || null, pack: /^[0-9a-fA-F]{64}$/.test(pack ?? "") ? `0x${pack.toLowerCase()}` : null };
  if (page === "recalls") return { page: "recalls" };
  return { page: page === "dev" ? "dev" : "app" };
}

// One shell for everyone. What you see depends on the role the registry
// gives your wallet address, not on anything you choose in the app.
export default function App() {
  const wallet = useWallet();
  const profile = useProfile(wallet.contracts, wallet.address);
  const route = useRoute();
  const pause = usePauseState(wallet);

  let body;
  if (route.page === "verify") body = <VerifyPage batchId={route.batchId} pack={route.pack} />;
  else if (route.page === "rx") body = <PrescriptionPage rxId={route.rxId} secret={route.secret} />;
  else if (route.page === "recalls") body = <RecallsPage />;
  else if (route.page === "dev") body = <DevPage />;
  else if (wallet.status !== "ready") body = <ConnectScreen wallet={wallet} />;
  else if (!wallet.deployment) body = <WrongNetwork wallet={wallet} />;
  else if (profile.loading) body = <p className="py-16 text-center text-sm text-slate-500">Reading the registry…</p>;
  else if (profile.error) body = <p className="py-16 text-center text-sm text-rose-700">{profile.error}</p>;
  else if (profile.active && profile.role === ROLES.MANUFACTURER) body = <ManufacturerDashboard wallet={wallet} profile={profile} />;
  else if (profile.active && profile.role === ROLES.DISTRIBUTOR) body = <DistributorDashboard wallet={wallet} profile={profile} />;
  else if (profile.active && profile.role === ROLES.PHARMACY) body = <PharmacyDashboard wallet={wallet} profile={profile} />;
  else if (profile.active && profile.role === ROLES.PRESCRIBER) body = <PrescriberDashboard wallet={wallet} profile={profile} />;
  else if (profile.active && profile.role === ROLES.REGULATOR) body = <RegulatorDashboard wallet={wallet} profile={profile} pause={pause} />;
  else if (profile.isAdmin) body = <AdminDashboard wallet={wallet} pause={pause} />;
  else body = <NotRegistered address={wallet.address} revokedName={profile.name} />;

  return (
    <div className="min-h-screen">
      <Header wallet={wallet} profile={profile} page={route.page} />
      {route.page === "app" && wallet.deployment && <PauseBanner pause={pause} />}
      {route.page === "app" && profile.adminInvited && !profile.isAdmin && (
        <AcceptAdminInvite registry={wallet.contracts.registry} onAccepted={profile.reload} />
      )}
      <main>{body}</main>
    </div>
  );
}
