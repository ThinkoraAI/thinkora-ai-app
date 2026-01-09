async function completeOnboarding() {
  const purpose = document.getElementById("purpose").value;
  const token = localStorage.getItem("authToken");

  await fetch("/user/purpose", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ purpose })
  });

  localStorage.setItem("userPurpose", purpose);
  localStorage.setItem("onboardingCompleted", "true");

  window.location.href = "index.html";
}
